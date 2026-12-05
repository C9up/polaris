/**
 * The worker protocol: how `ream mcp:serve` has the application's tools run
 * by a long-lived Node process. One JSON object per line, both ways.
 *
 * Started as `node <worker> <tools.json>`, the worker imports the module the
 * manifest names, then writes `{"type":"ready","protocol":1}`; when it cannot,
 * `{"type":"failed","message":"..."}`, and it exits with code 1.
 *
 * Then, from the parent:
 *   {"type":"call","id":1,"name":"canton_rate","input":{...}}
 *   {"type":"cancel","id":1}
 * and from the worker:
 *   {"type":"result","id":1,"ok":true,"content":"..."}
 *   {"type":"error","id":null,"message":"..."}    a line it could not read
 *
 * Calls run side by side; each is answered once. `ok: false` is a failure
 * meant for the agent (unknown tool, refused input, the tool's error), never
 * a stack trace. The worker leaves when its stdin ends. stdout carries only
 * the protocol: what the application writes there goes to stderr.
 */

import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { loadTools, type OnHostedToolError, ToolHost } from "./host.js";
import { isObject } from "./rpc.js";

/** The version of the protocol above. */
export const WORKER_PROTOCOL = 1;

/** The longest line the worker reads, in bytes. */
export const MAX_WORKER_LINE = 4 * 1024 * 1024;

export interface WorkerOptions {
	readonly tools: readonly unknown[];
	/** Where the parent's lines come from. */
	readonly input: Readable;
	/** Write one line (without its end) to the parent. */
	readonly write: (line: string) => void;
	readonly onToolError?: OnHostedToolError;
	readonly maxLineBytes?: number;
}

type Id = string | number;

/**
 * Serve the protocol until `input` ends. Writes `ready` first. Resolves once
 * the input ended and every call was answered.
 */
export async function runWorker(options: WorkerOptions): Promise<void> {
	const host = new ToolHost(options.tools, options.onToolError);
	const max = options.maxLineBytes ?? MAX_WORKER_LINE;
	const send = (message: Record<string, unknown>): void =>
		options.write(JSON.stringify(message));
	const running = new Map<Id, AbortController>();
	const settled: Promise<void>[] = [];

	const handle = (line: string): void => {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			send({ type: "error", id: null, message: "The line is not JSON." });
			return;
		}
		const id = isObject(message) ? message.id : undefined;
		if (
			!isObject(message) ||
			(typeof id !== "string" && typeof id !== "number")
		) {
			send({ type: "error", id: null, message: "The message has no id." });
			return;
		}
		if (message.type === "cancel") {
			running.get(id)?.abort();
			return;
		}
		if (message.type !== "call" || typeof message.name !== "string") {
			send({
				type: "error",
				id,
				message: "The message is neither a call nor a cancel.",
			});
			return;
		}
		if (running.has(id)) {
			send({ type: "error", id, message: "A call with this id is running." });
			return;
		}
		const controller = new AbortController();
		running.set(id, controller);
		settled.push(
			host
				.call(message.name, message.input, { signal: controller.signal })
				.then((result) => {
					running.delete(id);
					send({ type: "result", id, ...result });
				}),
		);
	};

	send({ type: "ready", protocol: WORKER_PROTOCOL });

	const tooLong = (): void =>
		send({
			type: "error",
			id: null,
			message: `The line is longer than ${max} bytes.`,
		});
	let pending = "";
	let skipping = false;
	options.input.setEncoding("utf8");
	for await (const chunk of options.input) {
		let text = pending + String(chunk);
		pending = "";
		let start = 0;
		let newline = text.indexOf("\n");
		while (newline !== -1) {
			const line = text.slice(start, newline).trim();
			if (skipping) skipping = false;
			else if (Buffer.byteLength(line, "utf8") > max) tooLong();
			else if (line !== "") handle(line);
			start = newline + 1;
			newline = text.indexOf("\n", start);
		}
		text = text.slice(start);
		if (skipping) continue;
		if (Buffer.byteLength(text, "utf8") > max) {
			tooLong();
			skipping = true;
			continue;
		}
		pending = text;
	}
	if (!skipping && pending.trim() !== "") handle(pending.trim());
	await Promise.all(settled);
}

/** What {@link startWorker} needs of the process, so a test can stand in. */
export interface WorkerProcess {
	readonly readFile: (path: string) => Promise<string>;
	readonly process: Pick<
		NodeJS.Process,
		"stdin" | "stdout" | "stderr" | "exitCode"
	> & {
		on(
			event: "unhandledRejection",
			listener: (reason: unknown) => void,
		): unknown;
	};
}

/**
 * Read the manifest, import its tools, and serve the protocol on the
 * process's stdin and stdout. What the application writes to stdout goes to
 * stderr. A failure to start is written as `failed`, with exit code 1.
 */
export async function startWorker(
	manifestPath: string | undefined,
	{ readFile, process: proc }: WorkerProcess,
): Promise<void> {
	const out = proc.stdout.write.bind(proc.stdout);
	const write = (line: string): void => {
		out(`${line}\n`);
	};
	// Only the protocol on stdout: console.log and the like go to stderr.
	proc.stdout.write = proc.stderr.write.bind(proc.stderr);
	const log = (text: string): void => {
		proc.stderr.write(`[polaris worker] ${text}\n`);
	};
	proc.on("unhandledRejection", (reason) => {
		log(
			`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
		);
	});

	let tools: unknown[];
	try {
		if (manifestPath === undefined) {
			throw new Error("usage: node worker-main.js <tools.json>");
		}
		const manifest: unknown = JSON.parse(await readFile(manifestPath));
		if (!isObject(manifest) || typeof manifest.module !== "string") {
			throw new Error(`'${manifestPath}' is not a tools manifest`);
		}
		if (manifest.protocol !== WORKER_PROTOCOL) {
			throw new Error(
				`'${manifestPath}' asks for worker protocol ${String(manifest.protocol)}; this polaris speaks ${WORKER_PROTOCOL}`,
			);
		}
		const base = pathToFileURL(resolve(manifestPath));
		tools = await loadTools(new URL(manifest.module, base));
	} catch (error) {
		write(
			JSON.stringify({
				type: "failed",
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		proc.exitCode = 1;
		return;
	}
	await runWorker({
		tools,
		input: proc.stdin,
		write,
		onToolError: (error, call) =>
			log(
				`'${call.name}' failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
			),
	});
}
