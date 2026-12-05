/**
 * The application's tools as an MCP server over Streamable HTTP, in a route
 * of the application, behind the application's own authentication.
 *
 * Stateless: each POST carries one JSON-RPC message and is answered with
 * JSON. No session, no server-sent stream, no notification of a changed
 * tool list: an agent reads the list when it connects.
 */

import type { PolarisTool } from "../tools.js";
import { type OnHostedToolError, ToolHost } from "./host.js";
import { isObject, type JsonObject } from "./rpc.js";

/** The protocol revisions the endpoint answers, newest first. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface McpEndpointOptions {
	/** The tools agents may list and call. */
	readonly tools: readonly PolarisTool[];
	/** What the server calls itself in `initialize`. Default `polaris`. */
	readonly name?: string;
	readonly version?: string;
	/** Told to the agent at `initialize`: how to use the tools. */
	readonly instructions?: string;
	/** Bytes of a request body. A larger one is answered 413. Default 1 MiB. */
	readonly maxBodyBytes?: number;
	/** Milliseconds a tool may take. Default 60 000. */
	readonly timeout?: number;
	/**
	 * The `Origin` values a request may carry. A request from a browser
	 * carries one: unless it is listed, it is answered 403, so a page cannot
	 * drive the tools with the user's cookies. Agents send none.
	 */
	readonly allowedOrigins?: readonly string[];
	/** Told of every failed call, with the error the agent does not see. */
	readonly onToolError?: OnHostedToolError;
}

/** A request, whichever framework received it. */
export interface EndpointRequest {
	readonly method: string;
	/** A header's value, by its lower-case name. */
	header(name: string): string | null | undefined;
	readonly body: string | Uint8Array;
	/** Aborted when the client leaves: the running tool is cancelled. */
	readonly signal?: AbortSignal;
}

export interface EndpointResponse {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	/** Empty when there is nothing to send. */
	readonly body: string;
}

export interface McpEndpoint {
	/** Answer one request. Never rejects. */
	handle(request: EndpointRequest): Promise<EndpointResponse>;
	/** The same, for a Fetch API `Request`. */
	fetch(request: Request): Promise<Response>;
}

type Id = string | number | null;

const json = (status: number, message: unknown): EndpointResponse => ({
	status,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(message),
});

const failure = (
	status: number,
	id: Id,
	code: number,
	message: string,
): EndpointResponse =>
	json(status, { jsonrpc: "2.0", id, error: { code, message } });

export function mcpEndpoint(options: McpEndpointOptions): McpEndpoint {
	const host = new ToolHost(options.tools, options.onToolError);
	const names = new Set(host.definitions.map((tool) => tool.name));
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
	const origins = new Set(options.allowedOrigins ?? []);
	const decoder = new TextDecoder("utf-8", { fatal: true });

	const answer = async (
		id: string | number,
		method: string,
		params: JsonObject,
		signal: AbortSignal | undefined,
	): Promise<EndpointResponse> => {
		const result = (value: unknown) =>
			json(200, { jsonrpc: "2.0", id, result: value });
		switch (method) {
			case "initialize": {
				const asked = params.protocolVersion;
				return result({
					protocolVersion:
						typeof asked === "string" && VERSIONS.includes(asked)
							? asked
							: VERSIONS[0],
					capabilities: { tools: { listChanged: false } },
					serverInfo: {
						name: options.name ?? "polaris",
						version: options.version ?? "0.0.0",
					},
					...(options.instructions !== undefined
						? { instructions: options.instructions }
						: {}),
				});
			}
			case "ping":
				return result({});
			case "tools/list":
				return result({ tools: host.definitions });
			case "tools/call": {
				const { name } = params;
				if (typeof name !== "string") {
					return failure(200, id, -32602, "`name` is missing.");
				}
				if (!names.has(name)) {
					return failure(200, id, -32602, `Unknown tool: ${name.slice(0, 64)}`);
				}
				const called = await host.call(name, params.arguments ?? {}, {
					signal,
					timeout,
				});
				return result({
					content: [{ type: "text", text: called.content }],
					isError: !called.ok,
				});
			}
			default:
				return failure(200, id, -32601, "Method not found");
		}
	};

	const handle = async (
		request: EndpointRequest,
	): Promise<EndpointResponse> => {
		if (request.method.toUpperCase() !== "POST") {
			return { status: 405, headers: { allow: "POST" }, body: "" };
		}
		const origin = request.header("origin");
		if (origin && !origins.has(origin)) {
			return failure(403, null, -32600, "This origin is not allowed.");
		}
		const version = request.header("mcp-protocol-version");
		if (version && !VERSIONS.includes(version)) {
			return failure(400, null, -32600, "Unsupported protocol version.");
		}
		const type = request.header("content-type") ?? "";
		if (!type.toLowerCase().startsWith("application/json")) {
			return failure(415, null, -32600, "The body must be JSON.");
		}
		const bytes =
			typeof request.body === "string"
				? Buffer.byteLength(request.body, "utf8")
				: request.body.byteLength;
		if (bytes > maxBodyBytes) {
			return failure(413, null, -32600, "The body is too large.");
		}
		let message: unknown;
		try {
			const text =
				typeof request.body === "string"
					? request.body
					: decoder.decode(request.body);
			message = JSON.parse(text);
		} catch {
			return failure(400, null, -32700, "Parse error");
		}
		if (!isObject(message) || message.jsonrpc !== "2.0") {
			return failure(400, null, -32600, "Invalid Request");
		}
		const { id, method } = message;
		// A notification, or a response to a request the endpoint never sends.
		if (id === undefined || typeof method !== "string") {
			return { status: 202, headers: {}, body: "" };
		}
		if (typeof id !== "string" && typeof id !== "number") {
			return failure(400, null, -32600, "Invalid Request");
		}
		const params = message.params ?? {};
		if (!isObject(params)) {
			return failure(200, id, -32602, "`params` must be an object.");
		}
		return answer(id, method, params, request.signal);
	};

	return {
		handle,
		async fetch(request: Request): Promise<Response> {
			const answered = await handle({
				method: request.method,
				header: (name) => request.headers.get(name),
				body: await readBody(request, maxBodyBytes),
				signal: request.signal,
			});
			return new Response(answered.body === "" ? null : answered.body, {
				status: answered.status,
				headers: answered.headers,
			});
		},
	};
}

/** The body, read up to one byte past `max`, so a larger one is refused unread. */
async function readBody(request: Request, max: number): Promise<Uint8Array> {
	if (request.body === null) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let seen = 0;
	try {
		while (seen <= max) {
			const { value, done } = await reader.read();
			if (done) break;
			chunks.push(value);
			seen += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return Buffer.concat(chunks);
}
