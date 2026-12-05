/**
 * The application's tools as an outside agent calls them: by name, with an
 * input to check, a deadline, and an answer that carries no stack trace.
 * Shared by the worker (`ream mcp:serve`) and the HTTP endpoint.
 */

import { pathToFileURL } from "node:url";
import { E_POLARIS_INVALID_REQUEST } from "../errors.js";
import { isTool, type PolarisTool } from "../tools.js";
import type { ToolDefinition } from "../types.js";
import { isObject } from "./rpc.js";

/** What an agent is answered for one call. */
export interface HostedResult {
	readonly ok: boolean;
	readonly content: string;
}

/** Told of every failed call, with the error the agent does not see. */
export type OnHostedToolError = (
	error: unknown,
	call: { readonly name: string; readonly input: unknown },
) => void;

export interface CallOptions {
	readonly signal?: AbortSignal | undefined;
	/** Milliseconds the tool may take. */
	readonly timeout?: number | undefined;
}

export class ToolHost {
	readonly #tools: Map<string, PolarisTool>;
	readonly #onToolError: OnHostedToolError | undefined;

	constructor(tools: readonly unknown[], onToolError?: OnHostedToolError) {
		this.#tools = toolMap(tools);
		this.#onToolError = onToolError;
	}

	get definitions(): ToolDefinition[] {
		return [...this.#tools.values()].map((tool) => tool.definition);
	}

	/**
	 * Run a tool. An unknown name, an input the schema refuses, a tool that
	 * throws, runs past `timeout` or is cancelled: each is answered with
	 * `ok: false` and a message meant for the agent. Never rejects.
	 */
	async call(
		name: string,
		input: unknown,
		options: CallOptions = {},
	): Promise<HostedResult> {
		const tool = this.#tools.get(name);
		if (tool === undefined) {
			return { ok: false, content: `Unknown tool '${name.slice(0, 64)}'.` };
		}
		const stop = new AbortController();
		const outer = options.signal;
		const signal = outer ? AbortSignal.any([stop.signal, outer]) : stop.signal;
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		const late = new Promise<HostedResult>((resolve) => {
			const giveUp = (content: string): void => {
				stop.abort();
				resolve({ ok: false, content });
			};
			if (options.timeout !== undefined) {
				timer = setTimeout(
					() => giveUp("The tool did not finish in time."),
					options.timeout,
				);
			}
			onAbort = () => giveUp("The call was cancelled.");
			if (outer?.aborted) onAbort();
			else outer?.addEventListener("abort", onAbort, { once: true });
		});
		const id = `mcp_${name}`;
		const run = tool
			.execute(
				{ type: "tool_call", id, name, input },
				{ toolCallId: id, signal },
			)
			.then((outcome): HostedResult => {
				if (!outcome.ok) this.#onToolError?.(outcome.error, { name, input });
				return { ok: outcome.ok, content: outcome.content };
			});
		try {
			return await Promise.race([run, late]);
		} finally {
			clearTimeout(timer);
			if (onAbort) outer?.removeEventListener("abort", onAbort);
		}
	}
}

/** The tools by name, refusing what is not a tool and a name used twice. */
function toolMap(tools: readonly unknown[]): Map<string, PolarisTool> {
	const map = new Map<string, PolarisTool>();
	for (const tool of tools) {
		if (!isTool(tool)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"the tools to expose must be built by defineTool()",
			]);
		}
		if (map.has(tool.name)) {
			throw new E_POLARIS_INVALID_REQUEST([
				`two tools to expose are named '${tool.name}'`,
			]);
		}
		map.set(tool.name, tool);
	}
	return map;
}

/** A module path, `file:` URL string or URL, as a URL. */
export function moduleUrl(module: string | URL): URL {
	if (module instanceof URL) return module;
	return module.startsWith("file:") ? new URL(module) : pathToFileURL(module);
}

/**
 * The tools a module exports: as its default export or as `tools`, a list or
 * a function (sync or async) that returns one. A function is where the
 * application boots what its tools need.
 */
export async function loadTools(module: string | URL): Promise<PolarisTool[]> {
	const url = moduleUrl(module);
	const imported: unknown = await import(url.href);
	let exported: unknown = isObject(imported)
		? (imported.default ?? imported.tools)
		: undefined;
	if (typeof exported === "function") exported = await exported();
	if (!Array.isArray(exported)) {
		throw new E_POLARIS_INVALID_REQUEST([
			`'${url.pathname}' must export its tools: a list, or a function returning one, as \`default\` or \`tools\``,
		]);
	}
	return [...toolMap(exported).values()];
}
