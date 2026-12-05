/**
 * An MCP server run as a child process, spoken to over its stdin and stdout:
 * one JSON-RPC message per line.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { E_POLARIS_MCP } from "../errors.js";
import type { Channel, ChannelEvents, JsonObject } from "./rpc.js";

export interface StdioServer {
	readonly type: "stdio";
	/** The program to run: `npx`, `node`, `/usr/local/bin/server`. */
	readonly command: string;
	readonly args?: readonly string[];
	/**
	 * Added to the few variables the server inherits (`PATH`, `HOME`...):
	 * the application's own environment, and the keys in it, is not passed on.
	 * The values are kept out of errors.
	 */
	readonly env?: Readonly<Record<string, string>>;
	readonly cwd?: string;
	/** Where the server's stderr goes. Default `inherit`: the application's. */
	readonly stderr?: "inherit" | "ignore";
}

/** What a stdio server inherits from the application's environment. */
const INHERITED =
	process.platform === "win32"
		? [
				"APPDATA",
				"HOMEDRIVE",
				"HOMEPATH",
				"LOCALAPPDATA",
				"PATH",
				"PROCESSOR_ARCHITECTURE",
				"SYSTEMDRIVE",
				"SYSTEMROOT",
				"TEMP",
				"USERNAME",
				"USERPROFILE",
				"PROGRAMFILES",
			]
		: ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

/** How long `close()` waits for the server to leave, at each step. */
const EXIT_GRACE_MS = 2_000;

/** The environment a stdio server is started with. */
export function stdioEnvironment(
	given: Readonly<Record<string, string>> = {},
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of INHERITED) {
		const value = process.env[key];
		// A shell function exported by bash starts with "()": not a value.
		if (value !== undefined && !value.startsWith("()")) env[key] = value;
	}
	return { ...env, ...given };
}

export function openStdio(
	name: string,
	server: StdioServer,
	maxMessageBytes: number,
	events: ChannelEvents,
): Channel {
	const child: ChildProcess = spawn(server.command, [...(server.args ?? [])], {
		env: stdioEnvironment(server.env),
		...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
		stdio: ["pipe", "pipe", server.stderr ?? "inherit"],
		shell: false,
		windowsHide: true,
	});
	let exited = false;
	let closing = false;
	const exit = new Promise<void>((resolve) => {
		child.once("exit", (code, signal) => {
			exited = true;
			resolve();
			if (!closing) {
				events.closed(
					new E_POLARIS_MCP([
						name,
						`the server exited (${signal ?? `code ${code}`})`,
					]),
				);
			}
		});
	});
	child.once("error", (error: NodeJS.ErrnoException) => {
		exited = true;
		events.closed(
			new E_POLARIS_MCP([
				name,
				`could not start '${server.command}' (${error.code ?? "unknown error"})`,
			]),
		);
	});
	// A write to a server that left fails here as well as in `send`.
	child.stdin?.on("error", () => undefined);

	const decoder = new StringDecoder("utf8");
	let pending: string[] = [];
	let pendingBytes = 0;
	const line = (text: string): void => {
		const trimmed = text.endsWith("\r") ? text.slice(0, -1) : text;
		if (trimmed.trim() === "") return;
		let message: unknown;
		try {
			message = JSON.parse(trimmed);
		} catch {
			// Not a message: a server that logs to stdout. Skipped.
			return;
		}
		events.receive(message);
	};
	child.stdout?.on("data", (chunk: Buffer) => {
		const text = decoder.write(chunk);
		let start = 0;
		let newline = text.indexOf("\n");
		while (newline !== -1) {
			pending.push(text.slice(start, newline));
			const whole = pending.join("");
			pending = [];
			pendingBytes = 0;
			line(whole);
			start = newline + 1;
			newline = text.indexOf("\n", start);
		}
		const rest = text.slice(start);
		pendingBytes += Buffer.byteLength(rest, "utf8");
		if (pendingBytes > maxMessageBytes) {
			pending = [];
			pendingBytes = 0;
			events.closed(
				new E_POLARIS_MCP([
					name,
					`the server sent a message longer than ${maxMessageBytes} bytes`,
				]),
			);
			closing = true;
			child.kill("SIGKILL");
			return;
		}
		if (rest !== "") pending.push(rest);
	});

	return {
		send(message: JsonObject): Promise<void> {
			const stdin = child.stdin;
			if (exited || stdin === null || !stdin.writable) {
				return Promise.reject(
					new E_POLARIS_MCP([name, "the server is not running"]),
				);
			}
			return new Promise((resolve, reject) => {
				stdin.write(`${JSON.stringify(message)}\n`, (error) => {
					if (error)
						reject(new E_POLARIS_MCP([name, "the server is not running"]));
					else resolve();
				});
			});
		},

		async close(): Promise<void> {
			closing = true;
			if (exited) return;
			child.stdin?.end();
			for (const signal of ["SIGTERM", "SIGKILL"] as const) {
				if (await settles(exit, EXIT_GRACE_MS)) return;
				child.kill(signal);
			}
			await settles(exit, EXIT_GRACE_MS);
		},
	};
}

/** Whether `promise` settles within `ms`. */
async function settles(promise: Promise<void>, ms: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
	});
	try {
		return await Promise.race([promise.then(() => true as const), late]);
	} finally {
		clearTimeout(timer);
	}
}
