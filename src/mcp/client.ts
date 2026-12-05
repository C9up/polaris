/**
 * A connection to one MCP server, whose tools become polaris tools.
 */

import { E_POLARIS_INVALID_REQUEST, E_POLARIS_MCP } from "../errors.js";
import { scrub } from "../redact.js";
import {
	defineTool,
	type PolarisTool,
	type ToolContext,
	ToolError,
} from "../tools.js";
import type { JsonSchema } from "../types.js";
import { type HttpChannel, type HttpServer, openHttp } from "./http.js";
import { isObject, type JsonObject, Session } from "./rpc.js";
import { openStdio, type StdioServer } from "./stdio.js";

/** The protocol revisions polaris speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = [
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
] as const;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESULT_BYTES = 256 * 1024;
const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Pages of `tools/list` read at most, and tools kept at most. */
const MAX_PAGES = 50;
const MAX_TOOLS = 1_000;
const PREFIX = /^[a-zA-Z0-9_-]*$/;

export interface McpOptions {
	/** What the server is called in errors: `github`, `files`. */
	readonly name: string;
	readonly server: StdioServer | HttpServer;
	/**
	 * The tools the model may see, by the server's names, or `all`. A name the
	 * server does not offer is listed in `skipped`.
	 */
	readonly allow: readonly string[] | "all";
	/** Put before every tool's name (`github_`), to keep the names of two servers apart. */
	readonly prefix?: string;
	/** Milliseconds one request may take, connecting included. Default 60 000. */
	readonly timeout?: number;
	/**
	 * Bytes of a tool's result, as the model would read it. A larger one is
	 * answered with a tool error. Default 256 KiB.
	 */
	readonly maxResultBytes?: number;
	/** Bytes of one message from the server. Default 4 MiB. */
	readonly maxMessageBytes?: number;
	/** Cancels connecting. */
	readonly signal?: AbortSignal;
	/**
	 * Told of what fails in the background: reading a tool list that changed,
	 * the stream an HTTP server sends notifications on.
	 */
	readonly onError?: (error: unknown) => void;
}

/** A tool of the server the model does not see, and why. */
export interface SkippedTool {
	readonly name: string;
	readonly reason: string;
}

/** What the server says of itself. Written by the server: untrusted. */
export interface McpServerInfo {
	readonly name?: string;
	readonly version?: string;
	readonly instructions?: string;
	readonly protocolVersion: string;
}

interface Listed {
	readonly name: string;
	readonly description: string;
	/** Absent when the server gave none: the tool is skipped. */
	readonly inputSchema: JsonSchema | undefined;
}

/** Connect to an MCP server and read its tools. */
export async function connectMcp(options: McpOptions): Promise<McpClient> {
	const settings = check(options);
	const secrets = new Set<string>();
	const server = options.server;
	let http: HttpChannel | undefined;
	let client: McpClient | undefined;
	const pendingNotifications: string[] = [];

	const session = new Session(
		options.name,
		(events) => {
			if (server.type === "stdio") {
				for (const value of Object.values(server.env ?? {})) secrets.add(value);
				return openStdio(
					options.name,
					server,
					settings.maxMessageBytes,
					events,
				);
			}
			for (const value of Object.values(server.headers ?? {}))
				secrets.add(value);
			const password = new URL(server.url).password;
			if (password !== "") secrets.add(decodeURIComponent(password));
			http = openHttp(
				options.name,
				server,
				settings.maxMessageBytes,
				secrets,
				events,
			);
			return http;
		},
		(method) => {
			if (client) client.notified(method);
			else pendingNotifications.push(method);
		},
	);
	const clean = (error: unknown): unknown =>
		scrub(error, options.name, [...secrets], (name, message) => {
			const prefix = `[polaris] the MCP server '${name}' failed: `;
			return new E_POLARIS_MCP([
				name,
				message.startsWith(prefix) ? message.slice(prefix.length) : message,
			]);
		});

	try {
		const init = await session.request(
			"initialize",
			{
				protocolVersion: MCP_PROTOCOL_VERSIONS[0],
				capabilities: {},
				clientInfo: { name: "polaris", version: "0.1" },
			},
			{
				timeout: settings.timeout,
				signal: options.signal,
				cancellable: false,
			},
		);
		if (!isObject(init) || typeof init.protocolVersion !== "string") {
			throw new E_POLARIS_MCP([
				options.name,
				"its `initialize` result is not valid",
			]);
		}
		const version = init.protocolVersion;
		if (!(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
			throw new E_POLARIS_MCP([
				options.name,
				`it speaks protocol version '${version.slice(0, 40)}', which polaris does not`,
			]);
		}
		http?.negotiated(version);
		session.notify("notifications/initialized");

		const serverInfo = isObject(init.serverInfo) ? init.serverInfo : {};
		const capabilities = isObject(init.capabilities) ? init.capabilities : {};
		const info: McpServerInfo = {
			protocolVersion: version,
			...(typeof serverInfo.name === "string" ? { name: serverInfo.name } : {}),
			...(typeof serverInfo.version === "string"
				? { version: serverInfo.version }
				: {}),
			...(typeof init.instructions === "string"
				? { instructions: init.instructions }
				: {}),
		};
		client = new McpClient(session, options, settings, info, clean, () =>
			isObject(capabilities.tools),
		);
		await client.refresh(options.signal);
		for (const method of pendingNotifications) client.notified(method);
		const tools = capabilities.tools;
		if (isObject(tools) && tools.listChanged === true) {
			http?.listen((error) => options.onError?.(clean(error)));
		}
		return client;
	} catch (error) {
		await session.close();
		throw clean(error);
	}
}

interface Settings {
	readonly prefix: string;
	readonly timeout: number;
	readonly maxResultBytes: number;
	readonly maxMessageBytes: number;
}

function check(options: McpOptions): Settings {
	const refuse = (problem: string): never => {
		throw new E_POLARIS_INVALID_REQUEST([problem]);
	};
	if (typeof options.name !== "string" || options.name === "") {
		refuse("an MCP server needs a `name`");
	}
	const server = options.server;
	if (
		!isObject(server) ||
		(server.type !== "stdio" && server.type !== "http")
	) {
		refuse("`server.type` is `stdio` or `http`");
	}
	if (
		server.type === "stdio" &&
		(typeof server.command !== "string" || server.command === "")
	) {
		refuse("a stdio server needs a `command`");
	}
	if (server.type === "http") {
		try {
			const url = new URL(server.url);
			if (url.protocol !== "https:" && url.protocol !== "http:")
				throw new Error();
		} catch {
			refuse("an HTTP server needs an http(s) `url`");
		}
	}
	const allow = options.allow;
	if (
		allow !== "all" &&
		!(Array.isArray(allow) && allow.every((name) => typeof name === "string"))
	) {
		refuse("`allow` is a list of tool names, or `all`");
	}
	const prefix = options.prefix ?? "";
	if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
		refuse("`prefix` holds only letters, digits, `_` and `-`");
	}
	const count = (
		key: string,
		value: number | undefined,
		fallback: number,
	): number => {
		const chosen = value ?? fallback;
		if (!(Number.isSafeInteger(chosen) && chosen > 0)) {
			refuse(`\`${key}\` must be a positive integer`);
		}
		return chosen;
	};
	return {
		prefix,
		timeout: count("timeout", options.timeout, DEFAULT_TIMEOUT_MS),
		maxResultBytes: count(
			"maxResultBytes",
			options.maxResultBytes,
			DEFAULT_MAX_RESULT_BYTES,
		),
		maxMessageBytes: count(
			"maxMessageBytes",
			options.maxMessageBytes,
			DEFAULT_MAX_MESSAGE_BYTES,
		),
	};
}

/**
 * One MCP server's tools, as polaris tools. `tools` is what to give a run;
 * a run that calls one of them is given the server's new tools when its list
 * changes.
 */
export class McpClient {
	readonly #session: Session;
	readonly #options: McpOptions;
	readonly #settings: Settings;
	readonly #clean: (error: unknown) => unknown;
	readonly #hasTools: () => boolean;
	/** Every tool built so far, by the server's name: kept, so a run sees one object per name. */
	readonly #built = new Map<string, PolarisTool>();
	/** The server's names offered by its last list. */
	#offered = new Set<string>();
	#tools: readonly PolarisTool[] = [];
	#skipped: readonly SkippedTool[] = [];
	#refreshing: Promise<void> | undefined;
	#stale = false;
	#closed = false;

	/** What the server said of itself when connecting. */
	readonly server: McpServerInfo;

	/** @internal Use {@link connectMcp}. */
	constructor(
		session: Session,
		options: McpOptions,
		settings: Settings,
		server: McpServerInfo,
		clean: (error: unknown) => unknown,
		hasTools: () => boolean,
	) {
		this.#session = session;
		this.#options = options;
		this.#settings = settings;
		this.server = server;
		this.#clean = clean;
		this.#hasTools = hasTools;
	}

	/** The server's tools the model may call: allowed, and usable by polaris. */
	get tools(): readonly PolarisTool[] {
		return this.#tools;
	}

	/** Allowed tools the model does not see, and why. */
	get skipped(): readonly SkippedTool[] {
		return this.#skipped;
	}

	/** End the session, and the server's process for a stdio server. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.#session.close();
	}

	/** @internal A notification from the server. */
	notified(method: string): void {
		if (method !== "notifications/tools/list_changed" || this.#closed) return;
		if (this.#refreshing !== undefined) {
			this.#stale = true;
			return;
		}
		this.#refreshing = (async () => {
			do {
				this.#stale = false;
				await this.refresh();
			} while (this.#stale && !this.#closed);
		})()
			.catch((error: unknown) => {
				if (!this.#closed) this.#options.onError?.(this.#clean(error));
			})
			.finally(() => {
				this.#refreshing = undefined;
			});
	}

	/** @internal Read the server's tool list again. */
	async refresh(signal?: AbortSignal): Promise<void> {
		const listed = this.#hasTools() ? await this.#list(signal) : [];
		const allow = this.#options.allow;
		const allowed = (name: string): boolean =>
			allow === "all" || allow.includes(name);
		const skipped: SkippedTool[] = [];
		const offered = new Set<string>();
		const tools: PolarisTool[] = [];

		for (const entry of listed) {
			if (!allowed(entry.name)) continue;
			offered.add(entry.name);
			let tool = this.#built.get(entry.name);
			if (tool === undefined) {
				try {
					tool = this.#build(entry);
				} catch (error) {
					skipped.push({
						name: entry.name,
						reason: error instanceof Error ? error.message : String(error),
					});
					continue;
				}
				this.#built.set(entry.name, tool);
			}
			tools.push(tool);
		}
		if (allow !== "all") {
			const names = new Set(listed.map((entry) => entry.name));
			for (const name of allow) {
				if (!names.has(name)) {
					skipped.push({ name, reason: "the server does not offer it" });
				}
			}
		}
		this.#offered = offered;
		this.#tools = tools;
		this.#skipped = skipped;
	}

	async #list(signal: AbortSignal | undefined): Promise<Listed[]> {
		const listed: Listed[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const result = await this.#session.request(
				"tools/list",
				cursor !== undefined ? { cursor } : undefined,
				{ timeout: this.#settings.timeout, signal },
			);
			if (!isObject(result) || !Array.isArray(result.tools)) {
				throw new E_POLARIS_MCP([
					this.#options.name,
					"its tool list is not valid",
				]);
			}
			for (const entry of result.tools) {
				if (!isObject(entry) || typeof entry.name !== "string") continue;
				listed.push({
					name: entry.name,
					description:
						typeof entry.description === "string"
							? entry.description
							: typeof entry.title === "string"
								? entry.title
								: "",
					inputSchema: isObject(entry.inputSchema)
						? (entry.inputSchema as JsonSchema)
						: undefined,
				});
			}
			if (listed.length > MAX_TOOLS) {
				throw new E_POLARIS_MCP([
					this.#options.name,
					`it offers more than ${MAX_TOOLS} tools`,
				]);
			}
			if (typeof result.nextCursor !== "string") return listed;
			cursor = result.nextCursor;
		}
		throw new E_POLARIS_MCP([
			this.#options.name,
			`its tool list runs over more than ${MAX_PAGES} pages`,
		]);
	}

	#build(entry: Listed): PolarisTool {
		if (entry.inputSchema === undefined) {
			throw new Error("it has no input schema");
		}
		const name = `${this.#settings.prefix}${entry.name}`;
		return defineTool<JsonObject>({
			name,
			description: entry.description,
			inputSchema: entry.inputSchema,
			run: (input, context) => this.#call(entry.name, input, context),
		});
	}

	async #call(
		name: string,
		input: JsonObject,
		context: ToolContext,
	): Promise<string> {
		if (!this.#offered.has(name)) {
			throw new ToolError(`The server no longer offers the tool '${name}'.`);
		}
		let result: unknown;
		try {
			result = await this.#session.request(
				"tools/call",
				{ name, arguments: input },
				{ timeout: this.#settings.timeout, signal: context.signal },
			);
		} catch (error) {
			throw this.#clean(error);
		}
		const text = resultText(this.#options.name, result);
		// A server tells of a changed list before it answers: let the list be
		// read again, so the run gets the new tools from the next request.
		if (this.#refreshing !== undefined) await this.#refreshing;
		this.#grow(context);
		if (Buffer.byteLength(text, "utf8") > this.#settings.maxResultBytes) {
			throw new ToolError(
				`The result is larger than ${this.#settings.maxResultBytes} bytes, and was dropped. Ask for less.`,
			);
		}
		if (isObject(result) && result.isError === true) {
			throw new ToolError(text === "" ? "The tool failed." : text);
		}
		return text;
	}

	/** Give the run the server's current tools: the new ones join it. */
	#grow(context: ToolContext): void {
		try {
			context.addTools(this.#tools);
		} catch (error) {
			// Outside a run, past the run's limit, or a name the run already has.
			if (!(error instanceof ToolError)) throw error;
		}
	}
}

/** What the model reads of a `tools/call` result. */
function resultText(server: string, result: unknown): string {
	if (!isObject(result)) {
		throw new E_POLARIS_MCP([server, "a tool result is not valid"]);
	}
	const content = result.content ?? [];
	if (!Array.isArray(content)) {
		throw new E_POLARIS_MCP([server, "a tool result is not valid"]);
	}
	const parts = content.map(partText);
	if (parts.length === 0 && result.structuredContent !== undefined) {
		return JSON.stringify(result.structuredContent);
	}
	return parts.join("\n\n");
}

function partText(part: unknown): string {
	if (!isObject(part)) return "[content not shown]";
	const mime =
		typeof part.mimeType === "string" ? part.mimeType : "unknown type";
	const size = (data: unknown): string =>
		typeof data === "string"
			? `, about ${Math.floor((data.length * 3) / 4)} bytes`
			: "";
	switch (part.type) {
		case "text":
			return typeof part.text === "string" ? part.text : "";
		case "image":
			return `[image: ${mime}${size(part.data)}, not shown]`;
		case "audio":
			return `[audio: ${mime}${size(part.data)}, not shown]`;
		case "resource_link":
			return `[resource: ${String(part.uri)}]`;
		case "resource": {
			const resource = isObject(part.resource) ? part.resource : {};
			if (typeof resource.text === "string") return resource.text;
			const type =
				typeof resource.mimeType === "string"
					? resource.mimeType
					: "unknown type";
			return `[resource: ${String(resource.uri)}, ${type}${size(resource.blob)}, not shown]`;
		}
		default:
			return `[${typeof part.type === "string" ? part.type.slice(0, 40) : "unknown"} content, not shown]`;
	}
}
