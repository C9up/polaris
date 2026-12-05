/**
 * The application's tools offered to outside agents: the `tools.json`
 * manifest, the worker protocol of `ream mcp:serve`, and the HTTP endpoint.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import {
	type EndpointRequest,
	loadTools,
	mcpEndpoint,
	runWorker,
	startWorker,
	WORKER_PROTOCOL,
	writeToolsManifest,
} from "../src/mcp/index.js";
import type { PolarisTool } from "../src/tools.js";
import appTools from "./fixtures/app-tools.js";
import { rejection } from "./helpers.js";

const fixture = (name: string): string =>
	fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

const temporary: string[] = [];
afterEach(async () => {
	await Promise.all(
		temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("writeToolsManifest", () => {
	it("lists the tools, and where the module and the worker are", async () => {
		const dir = await mkdtemp(join(tmpdir(), "polaris-manifest-"));
		temporary.push(dir);
		const output = join(dir, "build", "tools.json");
		const manifest = await writeToolsManifest({
			module: fixture("app-tools.ts"),
			output,
		});
		const written = JSON.parse(await readFile(output, "utf8"));
		expect(written).toEqual(manifest);
		expect(manifest.version).toBe(1);
		expect(manifest.protocol).toBe(WORKER_PROTOCOL);
		expect(manifest.tools.map((tool) => tool.name)).toEqual([
			"echo",
			"crash",
			"refuse",
			"slow",
		]);
		expect(manifest.tools[0]).toEqual({
			name: "echo",
			description: "Say it back",
			inputSchema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
			},
		});
		expect(resolve(dirname(output), manifest.module)).toBe(
			fixture("app-tools.ts"),
		);
		const worker = resolve(dirname(output), manifest.worker);
		expect(worker.endsWith("worker-main.ts")).toBe(true);
		expect(existsSync(worker)).toBe(true);
	});
});

describe("loadTools", () => {
	it("takes a list, or a function returning one, as default or tools", async () => {
		const tools = await loadTools(fixture("app-tools.ts"));
		expect(tools.map((tool) => tool.name)).toContain("echo");
		const fromUrl = await loadTools(
			new URL("./fixtures/twice-tools.ts", import.meta.url).href,
		).catch((error: unknown) => error);
		expect(fromUrl).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
	});

	it.each([
		["no list", "not-tools.ts", /must export its tools/],
		[
			"two tools under one name",
			"twice-tools.ts",
			/two tools to expose are named 'same'/,
		],
		[
			"something other than a tool",
			"stray-tools.ts",
			/must be built by defineTool/,
		],
	])("refuses a module with %s", async (_what, file, message) => {
		const error = await rejection(loadTools(fixture(file)));
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(String(error)).toMatch(message);
	});
});

/** A worker on in-memory streams: send lines, read what it answers. */
function worker(tools: readonly PolarisTool[]) {
	const input = new PassThrough();
	const lines: Record<string, unknown>[] = [];
	const waiters: (() => void)[] = [];
	const failures: unknown[] = [];
	const done = runWorker({
		tools,
		input,
		write: (line) => {
			lines.push(JSON.parse(line));
			for (const wake of waiters.splice(0)) wake();
		},
		onToolError: (error) => failures.push(error),
		maxLineBytes: 1_000,
	});
	const until = async (count: number): Promise<Record<string, unknown>[]> => {
		while (lines.length < count) {
			await new Promise<void>((wake) => waiters.push(wake));
		}
		return lines;
	};
	const send = (message: unknown): void => {
		input.write(
			`${typeof message === "string" ? message : JSON.stringify(message)}\n`,
		);
	};
	return { input, lines, until, send, done, failures };
}

describe("the worker", () => {
	it("says it is ready, then answers each call", async () => {
		const run = worker(await appTools());
		run.send({ type: "call", id: 1, name: "echo", input: { text: "hi" } });
		run.send({ type: "call", id: "b", name: "missing", input: {} });
		run.send({ type: "call", id: 3, name: "echo", input: { text: 3 } });
		run.send({ type: "call", id: 4, name: "refuse", input: {} });
		run.send({ type: "call", id: 5, name: "crash", input: {} });
		run.input.end();
		await run.done;
		expect(run.lines[0]).toEqual({ type: "ready", protocol: 1 });
		const byId = Object.fromEntries(
			run.lines.slice(1).map((line) => [line.id, line]),
		);
		expect(byId[1]).toEqual({
			type: "result",
			id: 1,
			ok: true,
			content: "echo: hi",
		});
		expect(byId.b).toEqual({
			type: "result",
			id: "b",
			ok: false,
			content: "Unknown tool 'missing'.",
		});
		expect(byId[3]).toMatchObject({
			ok: false,
			content: expect.stringMatching(/^Invalid input/),
		});
		expect(byId[4]).toMatchObject({ ok: false, content: "No such canton." });
		// No stack trace, no secret: the error goes to onToolError only.
		expect(byId[5]).toMatchObject({ ok: false, content: "The tool failed." });
		expect(JSON.stringify(run.lines)).not.toContain("hunter2");
		expect(String(run.failures.at(-1))).toContain("hunter2");
	});

	it("cancels a call it is told to", async () => {
		const run = worker(await appTools());
		run.send({ type: "call", id: 7, name: "slow", input: {} });
		run.send({ type: "call", id: 7, name: "slow", input: {} });
		await run.until(2);
		expect(run.lines[1]).toEqual({
			type: "error",
			id: 7,
			message: "A call with this id is running.",
		});
		run.send({ type: "cancel", id: 7 });
		await run.until(3);
		expect(run.lines[2]).toEqual({
			type: "result",
			id: 7,
			ok: false,
			content: "The call was cancelled.",
		});
		run.input.end();
		await run.done;
	});

	it("skips a line that grows too long across chunks", async () => {
		const run = worker(await appTools());
		run.input.write(`{"text":"${"x".repeat(1_500)}`);
		await run.until(2);
		expect(run.lines[1]).toEqual({
			type: "error",
			id: null,
			message: "The line is longer than 1000 bytes.",
		});
		run.input.write("still the same line");
		await new Promise((wake) => setImmediate(wake));
		run.input.write('"}\n');
		run.send({ type: "call", id: 1, name: "echo", input: { text: "next" } });
		run.input.write(`{"long":"${"y".repeat(1_500)}`);
		run.input.end();
		await run.done;
		// The call answers once its tool ran, after the error written at once.
		expect(run.lines.slice(2)).toEqual([
			{
				type: "error",
				id: null,
				message: "The line is longer than 1000 bytes.",
			},
			{ type: "result", id: 1, ok: true, content: "echo: next" },
		]);
	});

	it("answers a line it cannot read with an error, and goes on", async () => {
		const run = worker(await appTools());
		run.send("not json");
		run.send({ type: "call", name: "echo" });
		run.send({ type: "dance", id: 2 });
		run.send(
			`{"type":"call","id":9,"name":"echo","input":{"text":"${"x".repeat(2_000)}"}}`,
		);
		run.input.write(
			'{"type":"call","id":10,"name":"echo","input":{"text":"last"}}',
		);
		run.input.end();
		await run.done;
		expect(run.lines.slice(1)).toEqual([
			{ type: "error", id: null, message: "The line is not JSON." },
			{ type: "error", id: null, message: "The message has no id." },
			{
				type: "error",
				id: 2,
				message: "The message is neither a call nor a cancel.",
			},
			{
				type: "error",
				id: null,
				message: "The line is longer than 1000 bytes.",
			},
			{ type: "result", id: 10, ok: true, content: "echo: last" },
		]);
	});
});

/** A process stand-in for `startWorker`. */
function fakeProcess(manifest: string | Error) {
	const stdin = new PassThrough();
	const out: string[] = [];
	const err: string[] = [];
	const proc = {
		stdin,
		stdout: { write: (text: string) => out.push(text) > 0 },
		stderr: { write: (text: string) => err.push(text) > 0 },
		exitCode: undefined as number | undefined,
		rejected: undefined as ((reason: unknown) => void) | undefined,
		on(_event: "unhandledRejection", listener: (reason: unknown) => void) {
			proc.rejected = listener;
			return proc;
		},
	};
	const io = {
		readFile: async () => {
			if (manifest instanceof Error) throw manifest;
			return manifest;
		},
		process: proc as never,
	};
	return { proc, io, out, err };
}

describe("startWorker", () => {
	const manifestPath = fixture("tools.json");

	it("imports the manifest's module and serves on stdin and stdout", async () => {
		const fake = fakeProcess(
			JSON.stringify({ protocol: 1, module: "./app-tools.ts" }),
		);
		const started = startWorker(manifestPath, fake.io);
		fake.proc.stdin.end(
			`${JSON.stringify({ type: "call", id: 1, name: "crash", input: {} })}\n`,
		);
		await started;
		expect(fake.out.map((line) => JSON.parse(line))).toEqual([
			{ type: "ready", protocol: 1 },
			{ type: "result", id: 1, ok: false, content: "The tool failed." },
		]);
		// The error, with its stack, is logged on stderr.
		expect(fake.err.join("")).toMatch(/'crash' failed: Error: connect failed/);
		// What the application writes to stdout goes to stderr.
		fake.proc.stdout.write("console.log output");
		expect(fake.err.at(-1)).toBe("console.log output");
		fake.proc.rejected?.(new Error("leaked"));
		expect(fake.err.at(-1)).toMatch(/unhandled rejection: leaked/);
		expect(fake.proc.exitCode).toBeUndefined();
	});

	it.each([
		[
			"no manifest path",
			undefined,
			"{}",
			/usage: node worker-main.js <tools.json>/,
		],
		[
			"a file that is not a manifest",
			manifestPath,
			"[]",
			/is not a tools manifest/,
		],
		[
			"another protocol",
			manifestPath,
			JSON.stringify({ protocol: 2, module: "./app-tools.ts" }),
			/asks for worker protocol 2; this polaris speaks 1/,
		],
		["a manifest it cannot read", manifestPath, new Error("ENOENT"), /ENOENT/],
		[
			"a module without tools",
			manifestPath,
			JSON.stringify({ protocol: 1, module: "./not-tools.ts" }),
			/must export its tools/,
		],
	])("fails with %s", async (_what, path, manifest, message) => {
		const fake = fakeProcess(manifest);
		await startWorker(path, fake.io);
		expect(fake.out).toHaveLength(1);
		const line = JSON.parse(fake.out[0] as string);
		expect(line.type).toBe("failed");
		expect(line.message).toMatch(message);
		expect(fake.proc.exitCode).toBe(1);
	});
});

describe("mcpEndpoint", () => {
	const post = (
		body: unknown,
		headers: Record<string, string> = {},
		signal?: AbortSignal,
	): EndpointRequest => ({
		method: "POST",
		header: (name) =>
			({ "content-type": "application/json", ...headers })[name],
		body: typeof body === "string" ? body : JSON.stringify(body),
		...(signal ? { signal } : {}),
	});
	const rpc = (method: string, params?: unknown, id: unknown = 1) => ({
		jsonrpc: "2.0",
		id,
		method,
		...(params !== undefined ? { params } : {}),
	});
	const endpoint = async (options = {}) =>
		mcpEndpoint({
			tools: await appTools(),
			name: "app",
			version: "2.0",
			...options,
		});
	const reply = async (
		answer: Promise<{ status: number; body: string }>,
	): Promise<{ status: number; message: Record<string, unknown> }> => {
		const { status, body } = await answer;
		return { status, message: JSON.parse(body) };
	};

	it("answers initialize, ping and tools/list", async () => {
		const mcp = await endpoint({ instructions: "Ask about cantons." });
		const init = await reply(
			mcp.handle(post(rpc("initialize", { protocolVersion: "2025-06-18" }))),
		);
		expect(init).toEqual({
			status: 200,
			message: {
				jsonrpc: "2.0",
				id: 1,
				result: {
					protocolVersion: "2025-06-18",
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "app", version: "2.0" },
					instructions: "Ask about cantons.",
				},
			},
		});
		const newer = await reply(
			mcp.handle(post(rpc("initialize", { protocolVersion: "2099-01-01" }))),
		);
		expect(newer.message).toMatchObject({
			result: { protocolVersion: "2025-11-25" },
		});
		expect((await reply(mcp.handle(post(rpc("ping"))))).message).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: {},
		});
		const list = await reply(mcp.handle(post(rpc("tools/list"))));
		expect(list.message).toMatchObject({
			result: {
				tools: expect.arrayContaining([
					expect.objectContaining({ name: "echo" }),
				]),
			},
		});
	});

	it("runs a call, and gives a failure as a tool error without its details", async () => {
		const failures: unknown[] = [];
		const mcp = await endpoint({
			onToolError: (error: unknown) => failures.push(error),
		});
		const ok = await reply(
			mcp.handle(
				post(rpc("tools/call", { name: "echo", arguments: { text: "hi" } })),
			),
		);
		expect(ok.message).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: "echo: hi" }], isError: false },
		});
		const crash = await mcp.handle(post(rpc("tools/call", { name: "crash" })));
		expect(JSON.parse(crash.body)).toMatchObject({
			result: {
				content: [{ type: "text", text: "The tool failed." }],
				isError: true,
			},
		});
		expect(crash.body).not.toContain("hunter2");
		expect(failures).toHaveLength(1);
		const invalid = await reply(
			mcp.handle(
				post(rpc("tools/call", { name: "echo", arguments: { text: 1 } })),
			),
		);
		expect(invalid.message).toMatchObject({ result: { isError: true } });
	});

	it("gives up a tool past the timeout, or when the client leaves", async () => {
		const mcp = await endpoint({ timeout: 50 });
		const late = await reply(
			mcp.handle(post(rpc("tools/call", { name: "slow" }))),
		);
		expect(late.message).toMatchObject({
			result: {
				content: [{ type: "text", text: "The tool did not finish in time." }],
			},
		});
		const left = await reply(
			mcp.handle(
				post(rpc("tools/call", { name: "slow" }), {}, AbortSignal.abort()),
			),
		);
		expect(left.message).toMatchObject({
			result: { content: [{ type: "text", text: "The call was cancelled." }] },
		});
	});

	it("answers JSON-RPC errors", async () => {
		const mcp = await endpoint();
		const error = async (body: unknown) =>
			(await reply(mcp.handle(post(body)))).message.error;
		expect(await error(rpc("tools/call", { name: "nope" }))).toEqual({
			code: -32602,
			message: "Unknown tool: nope",
		});
		expect(await error(rpc("tools/call", {}))).toMatchObject({ code: -32602 });
		expect(await error(rpc("tools/call", [1]))).toMatchObject({ code: -32602 });
		expect(await error(rpc("resources/list"))).toEqual({
			code: -32601,
			message: "Method not found",
		});
	});

	it.each([
		["a method other than POST", { method: "GET" }, 405],
		["a browser origin", { headers: { origin: "https://evil.test" } }, 403],
		[
			"an unknown protocol version",
			{ headers: { "mcp-protocol-version": "1999-01-01" } },
			400,
		],
		[
			"a body that is not JSON",
			{ headers: { "content-type": "text/plain" } },
			415,
		],
		["a body over maxBodyBytes", { body: { pad: "x".repeat(2_000) } }, 413],
		["invalid JSON", { body: "{" }, 400],
		["a message without jsonrpc", { body: { id: 1, method: "ping" } }, 400],
		["a batch", { body: [rpc("ping")] }, 400],
		[
			"an id that is not a string or number",
			{ body: rpc("ping", undefined, {}) },
			400,
		],
	])(
		"refuses %s",
		async (_what, change: {
			method?: string;
			headers?: Record<string, string>;
			body?: unknown;
		}, status) => {
			const mcp = await endpoint({ maxBodyBytes: 1_000 });
			const request = post(change.body ?? rpc("ping"), change.headers);
			const answer = await mcp.handle({
				...request,
				method: change.method ?? "POST",
			});
			expect(answer.status).toBe(status);
		},
	);

	it("calls itself polaris unless named, and refuses a body without a type", async () => {
		const mcp = mcpEndpoint({ tools: await appTools() });
		const init = await reply(mcp.handle(post(rpc("initialize", {}))));
		expect(init.message).toMatchObject({
			result: {
				protocolVersion: "2025-11-25",
				serverInfo: { name: "polaris", version: "0.0.0" },
			},
		});
		expect(init.message).not.toHaveProperty("result.instructions");
		const untyped = await mcp.handle({
			method: "POST",
			header: () => undefined,
			body: JSON.stringify(rpc("ping")),
		});
		expect(untyped.status).toBe(415);
	});

	it("accepts a listed origin, and notifications with 202", async () => {
		const mcp = await endpoint({ allowedOrigins: ["https://app.test"] });
		const allowed = await mcp.handle(
			post(rpc("ping"), { origin: "https://app.test" }),
		);
		expect(allowed.status).toBe(200);
		const notified = await mcp.handle(
			post({ jsonrpc: "2.0", method: "notifications/initialized" }),
		);
		expect(notified).toEqual({ status: 202, headers: {}, body: "" });
	});

	it("serves a Fetch API request", async () => {
		const mcp = await endpoint({ maxBodyBytes: 1_000 });
		const request = (body: string, headers: Record<string, string> = {}) =>
			new Request("https://app.test/mcp", {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body,
			});
		const ok = await mcp.fetch(request(JSON.stringify(rpc("ping"))));
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
		const large = await mcp.fetch(request("x".repeat(5_000)));
		expect(large.status).toBe(413);
		const bytes = await mcp.fetch(
			new Request("https://app.test/mcp", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: new Uint8Array([0xff, 0xfe]),
			}),
		);
		expect(bytes.status).toBe(400);
		const get = await mcp.fetch(new Request("https://app.test/mcp"));
		expect(get.status).toBe(405);
		expect(await get.text()).toBe("");
	});
});
