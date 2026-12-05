/**
 * The MCP client against a real child process: the fake server of
 * `fixtures/mcp-server.ts`, run by node over stdio.
 */

import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import {
	connectMcp,
	type McpClient,
	type McpOptions,
	type StdioServer,
} from "../src/mcp/index.js";
import { stdioEnvironment } from "../src/mcp/stdio.js";
import { Polaris } from "../src/Polaris.js";
import type { PolarisTool, ToolOutcome } from "../src/tools.js";
import type { ChatRequest, ToolResultPart } from "../src/types.js";
import type { FakeMcpOptions } from "./fixtures/mcp-server.js";
import { ask, makeDriver, rejection } from "./helpers.js";

const SERVER = fileURLToPath(
	new URL("./fixtures/mcp-server.ts", import.meta.url),
);

const stdio = (
	options: FakeMcpOptions = {},
	extra: Partial<StdioServer> = {},
): StdioServer => ({
	type: "stdio",
	command: process.execPath,
	args: [SERVER, JSON.stringify(options)],
	stderr: "ignore",
	...extra,
});

const open: McpClient[] = [];

async function connect(
	server: FakeMcpOptions = {},
	options: Partial<McpOptions> = {},
): Promise<McpClient> {
	const client = await connectMcp({
		name: "fake",
		server: stdio(server),
		allow: "all",
		...options,
	});
	open.push(client);
	return client;
}

afterEach(async () => {
	await Promise.all(open.splice(0).map((client) => client.close()));
});

function tool(client: McpClient, name: string): PolarisTool {
	const found = client.tools.find((one) => one.name === name);
	if (found === undefined) throw new Error(`no tool '${name}'`);
	return found;
}

function call(
	client: McpClient,
	name: string,
	input: unknown = {},
	signal: AbortSignal = new AbortController().signal,
): Promise<ToolOutcome> {
	return tool(client, name).execute(
		{ type: "tool_call", id: "c1", name, input },
		{ toolCallId: "c1", signal },
	);
}

const names = (client: McpClient) => client.tools.map((one) => one.name);

function answered(requests: readonly ChatRequest[], index: number): string[] {
	const last = requests[index]?.messages.at(-1);
	if (last?.role !== "user" || typeof last.content === "string") return [];
	return last.content
		.filter((part): part is ToolResultPart => part.type === "tool_result")
		.map((part) => part.content);
}

describe("connectMcp over stdio", () => {
	it("reads the server's tools, and what it says of itself", async () => {
		const client = await connect();
		expect(names(client)).toEqual(
			expect.arrayContaining(["echo", "add", "picture", "slow", "grow"]),
		);
		expect(client.server).toEqual({
			name: "fake",
			version: "1.0",
			instructions: "Use the tools.",
			protocolVersion: "2025-11-25",
		});
		const echo = tool(client, "echo").definition;
		expect(echo.description).toBe("Say it back");
		// No description: the title stands in.
		expect(tool(client, "add").definition.description).toBe("Add two numbers");
	});

	it("skips the tools polaris cannot use, and says why", async () => {
		const client = await connect();
		const skipped = Object.fromEntries(
			client.skipped.map((one) => [one.name, one.reason]),
		);
		expect(Object.keys(skipped).sort()).toEqual([
			"bad.name",
			"conditional",
			"no_schema",
		]);
		expect(skipped.no_schema).toBe("it has no input schema");
		expect(skipped["bad.name"]).toMatch(/name/);
		expect(skipped.conditional).toMatch(/if/);
		expect(names(client)).not.toContain("bad.name");
	});

	it("keeps to the allowlist, and lists the allowed tools the server lacks", async () => {
		const client = await connect({}, { allow: ["echo", "missing"] });
		expect(names(client)).toEqual(["echo"]);
		expect(client.skipped).toEqual([
			{ name: "missing", reason: "the server does not offer it" },
		]);
	});

	it("puts the prefix before every name, and calls the server's own", async () => {
		const client = await connect({}, { allow: ["echo"], prefix: "fake_" });
		expect(names(client)).toEqual(["fake_echo"]);
		expect(await call(client, "fake_echo", { text: "hi" })).toEqual({
			ok: true,
			content: "echo: hi",
		});
	});

	it("reads a tool list given over several pages", async () => {
		const paged = await connect({ pageSize: 2 });
		const whole = await connect();
		expect(names(paged)).toEqual(names(whole));
	});

	it("has no tools when the server announces none", async () => {
		const client = await connect({ noTools: true }, { allow: ["echo"] });
		expect(client.tools).toEqual([]);
		expect(client.skipped).toEqual([
			{ name: "echo", reason: "the server does not offer it" },
		]);
	});

	it("skips what a server logs on stdout", async () => {
		const client = await connect({ noise: true }, { allow: ["echo"] });
		expect(names(client)).toEqual(["echo"]);
	});

	it("gives a run the server's tools", async () => {
		const client = await connect({}, { allow: ["echo"] });
		const polaris = new Polaris({
			default: "main",
			providers: { main: () => makeDriver() },
		});
		const fake = polaris.fake();
		fake.callTool("echo", { text: "salut" }).reply("Done.");
		const result = await polaris.run({ ...ask(), tools: client.tools });
		expect(result.response.text).toBe("Done.");
		expect(answered(fake.requests, 1)).toEqual(["echo: salut"]);
	});

	it("checks the input against the server's schema before calling it", async () => {
		const client = await connect({}, { allow: ["echo"] });
		const outcome = await call(client, "echo", { text: 3 });
		expect(outcome.ok).toBe(false);
		expect(outcome.content).toMatch(/^Invalid input/);
	});
});

describe("what the model reads of a result", () => {
	it("keeps text, and names what it cannot show", async () => {
		const client = await connect();
		expect(await call(client, "picture")).toEqual({
			ok: true,
			content: [
				"here",
				"[image: image/png, about 6 bytes, not shown]",
				"[audio: audio/wav, about 6 bytes, not shown]",
				"[resource: file:///a.txt]",
				"inline",
				"[resource: file:///c.bin, application/zip, about 6 bytes, not shown]",
				"[hologram content, not shown]",
				"[content not shown]",
			].join("\n\n"),
		});
	});

	it("sends structured content as JSON when there is no other", async () => {
		const client = await connect();
		expect(await call(client, "add", { a: 1, b: 2 })).toEqual({
			ok: true,
			content: '{"sum":3}',
		});
	});

	it("gives the model the server's error", async () => {
		const client = await connect();
		const failed = await call(client, "fail");
		expect(failed).toMatchObject({ ok: false, content: "No such canton." });
		const quiet = await call(client, "fail_quietly");
		expect(quiet).toMatchObject({ ok: false, content: "The tool failed." });
	});

	it("drops a result larger than maxResultBytes", async () => {
		const client = await connect({}, { maxResultBytes: 100 });
		expect((await call(client, "big", { size: 100 })).ok).toBe(true);
		const outcome = await call(client, "big", { size: 101 });
		expect(outcome).toMatchObject({
			ok: false,
			content:
				"The result is larger than 100 bytes, and was dropped. Ask for less.",
		});
	});

	it("refuses a result that is not valid", async () => {
		const client = await connect();
		const outcome = await call(client, "invalid");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toBeInstanceOf(errors.E_POLARIS_MCP);
		expect(String(outcome.error)).toMatch(/a tool result is not valid/);
	});
});

describe("tools that change", () => {
	it("gives a run the tools the server adds while it runs", async () => {
		const client = await connect();
		expect(names(client)).not.toContain("extra");
		const polaris = new Polaris({
			default: "main",
			providers: { main: () => makeDriver() },
		});
		const fake = polaris.fake();
		fake.callTool("grow", {}).callTool("extra", {}).reply("Done.");
		const result = await polaris.run({ ...ask(), tools: client.tools });
		expect(result.response.text).toBe("Done.");
		expect(fake.requests[1]?.tools?.map((one) => one.name)).toContain("extra");
		expect(answered(fake.requests, 2)).toEqual(["extra ran"]);
		expect(names(client)).toContain("extra");
	});

	it("keeps one object per tool across lists", async () => {
		const client = await connect();
		const echo = tool(client, "echo");
		await call(client, "grow");
		expect(tool(client, "echo")).toBe(echo);
	});

	it("answers a call to a tool the server dropped without calling it", async () => {
		const client = await connect();
		const echo = tool(client, "echo");
		await call(client, "shrink");
		expect(names(client)).not.toContain("echo");
		const outcome = await echo.execute(
			{ type: "tool_call", id: "c2", name: "echo", input: { text: "hi" } },
			{ toolCallId: "c2", signal: new AbortController().signal },
		);
		expect(outcome).toMatchObject({
			ok: false,
			content: "The server no longer offers the tool 'echo'.",
		});
	});
});

describe("the session", () => {
	it("answers the server's ping, and refuses what it does not offer", async () => {
		const client = await connect();
		const outcome = await call(client, "ask_back");
		expect(outcome).toEqual({
			ok: true,
			content: '[{},{"code":-32601,"message":"Method not found"}]',
		});
	});

	it("gives up a call that runs past the timeout, and tells the server", async () => {
		const client = await connect({}, { timeout: 300 });
		const outcome = await call(client, "slow");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toBeInstanceOf(errors.E_POLARIS_MCP);
		expect(String(outcome.error)).toMatch(
			/'tools\/call' did not finish within 300 ms/,
		);
		const told = await call(client, "cancelled");
		expect(told.ok && JSON.parse(told.content)).toHaveLength(1);
	});

	it("gives up a call when the run is cancelled, and tells the server", async () => {
		const client = await connect();
		const controller = new AbortController();
		const reason = new Error("stop");
		const pending = call(client, "slow", {}, controller.signal);
		setTimeout(() => controller.abort(reason), 50);
		const outcome = await pending;
		expect(outcome).toMatchObject({ ok: false, error: reason });
		const told = await call(client, "cancelled");
		expect(told.ok && JSON.parse(told.content)).toHaveLength(1);
	});

	it("fails every later call once the server exits", async () => {
		const client = await connect();
		const outcome = await call(client, "exit");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(String(outcome.error)).toMatch(/the server exited \(code 3\)/);
		const after = await call(client, "echo", { text: "hi" });
		expect(after.ok || String(after.error)).toMatch(/the server exited/);
	});

	it("ends the session on close", async () => {
		const client = await connect();
		await client.close();
		await client.close();
		const outcome = await call(client, "echo", { text: "hi" });
		expect(outcome.ok || String(outcome.error)).toMatch(
			/the connection was closed/,
		);
	});

	it("stops a server that does not leave when its stdin ends", async () => {
		const client = await connect({ stubborn: true });
		const started = Date.now();
		await client.close();
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("starts the server with a few variables of the environment, and its own", async () => {
		vi.stubEnv("POLARIS_MCP_LEAK", "do-not-pass");
		try {
			const client = await connect(
				{},
				{ server: stdio({}, { env: { SERVER_ONLY: "yes" } }) },
			);
			const outcome = await call(client, "env");
			const keys: string[] = outcome.ok ? JSON.parse(outcome.content) : [];
			expect(keys).toContain("SERVER_ONLY");
			expect(keys).toContain("PATH");
			expect(keys).not.toContain("POLARIS_MCP_LEAK");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("passes no exported shell function on", () => {
		vi.stubEnv("SHELL", "() { evil; }");
		try {
			expect(stdioEnvironment()).not.toHaveProperty("SHELL");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("connecting fails", () => {
	it("when the command cannot start", async () => {
		const error = await rejection(
			connectMcp({
				name: "fake",
				server: { type: "stdio", command: "/nonexistent/polaris-mcp" },
				allow: "all",
			}),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_MCP);
		expect(String(error)).toMatch(
			/the MCP server 'fake' failed: could not start '\/nonexistent\/polaris-mcp' \(ENOENT\)/,
		);
	});

	it("when the server speaks a protocol version polaris does not", async () => {
		const error = await rejection(connect({ protocolVersion: "1999-01-01" }));
		expect(String(error)).toMatch(/protocol version '1999-01-01'/);
	});

	it("when the server refuses, without the secrets it was given", async () => {
		const error = await rejection(
			connect(
				{},
				{
					server: stdio(
						{ refuse: "bad key tok-4f9a2c" },
						{ env: { API_KEY: "tok-4f9a2c" } },
					),
				},
			),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_MCP);
		expect(String(error)).toMatch(/'initialize' was refused: bad key/);
		expect(String(error)).not.toContain("tok-4f9a2c");
		expect(JSON.stringify(error)).not.toContain("tok-4f9a2c");
	});

	it("when a message runs past maxMessageBytes", async () => {
		const error = await rejection(
			connect({ oversize: 5_000 }, { maxMessageBytes: 1_000 }),
		);
		expect(String(error)).toMatch(/longer than 1000 bytes/);
	});

	it("when it takes longer than the timeout", async () => {
		const error = await rejection(
			connectMcp({
				name: "fake",
				server: stdio(
					{},
					{
						command: process.execPath,
						args: ["-e", "setInterval(()=>{},1e3)"],
					},
				),
				allow: "all",
				timeout: 300,
			}),
		);
		expect(String(error)).toMatch(/'initialize' did not finish within 300 ms/);
	});

	it("when its signal is aborted", async () => {
		const reason = new Error("not now");
		const error = await rejection(
			connect({}, { signal: AbortSignal.abort(reason) }),
		);
		expect(error).toBe(reason);
	});

	it.each([
		["a name", { name: "" }, /needs a `name`/],
		["a server type", { server: { type: "ws" } }, /`server.type`/],
		[
			"a command",
			{ server: { type: "stdio", command: "" } },
			/needs a `command`/,
		],
		[
			"an http(s) url",
			{ server: { type: "http", url: "ftp://x" } },
			/http\(s\) `url`/,
		],
		[
			"an url at all",
			{ server: { type: "http", url: "not a url" } },
			/http\(s\) `url`/,
		],
		["an allowlist", { allow: "some" }, /`allow`/],
		["names in the allowlist", { allow: [3] }, /`allow`/],
		["a plain prefix", { prefix: "a.b" }, /`prefix`/],
		["a positive timeout", { timeout: 0 }, /`timeout`/],
		["a whole maxResultBytes", { maxResultBytes: 1.5 }, /`maxResultBytes`/],
	])("when the options lack %s", async (_what, wrong, message) => {
		const error = await rejection(
			connectMcp({
				name: "fake",
				server: stdio(),
				allow: "all",
				...(wrong as Partial<McpOptions>),
			}),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(String(error)).toMatch(message);
	});
});
