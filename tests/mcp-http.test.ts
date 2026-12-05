/**
 * The MCP client over Streamable HTTP, against the fake server's engine
 * behind a stubbed `fetch`.
 */

import { afterEach, describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import {
	connectMcp,
	type HttpServer,
	type McpClient,
	type McpOptions,
} from "../src/mcp/index.js";
import type { ToolOutcome } from "../src/tools.js";
import type { Transport } from "../src/types.js";
import {
	type FakeMcpOptions,
	fakeMcp,
	type Message,
} from "./fixtures/mcp-server.js";
import { rejection } from "./helpers.js";

const URL_ = "https://mcp.example.test/mcp";

interface Seen {
	readonly method: string;
	readonly headers: Headers;
	readonly body?: Message;
}

interface Behaviour {
	/** Answer with an event stream instead of JSON. */
	readonly stream?: boolean;
	/** Answer this status to every request before it. */
	readonly status?: (seen: Seen, index: number) => Response | undefined;
	/** What a GET (the server's own stream) gets. */
	readonly listen?: () => Response;
}

const sse = (
	messages: readonly unknown[],
	open = false,
): ReadableStream<Uint8Array> => {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const message of messages) {
				controller.enqueue(
					encoder.encode(`data: ${JSON.stringify(message)}\n\n`),
				);
			}
			if (!open) controller.close();
		},
	});
};

function stub(options: FakeMcpOptions = {}, behaviour: Behaviour = {}) {
	const engine = fakeMcp(options);
	const seen: Seen[] = [];
	const fetch: Transport = async (_input, init = {}) => {
		const headers = new Headers(init.headers);
		const body =
			typeof init.body === "string"
				? (JSON.parse(init.body) as Message)
				: undefined;
		const one: Seen = {
			method: init.method ?? "GET",
			headers,
			...(body ? { body } : {}),
		};
		seen.push(one);
		const early = behaviour.status?.(one, seen.length - 1);
		if (early !== undefined) return early;
		if (one.method === "DELETE") return new Response(null, { status: 200 });
		if (one.method === "GET") {
			return behaviour.listen?.() ?? new Response(null, { status: 405 });
		}
		if (body === undefined) throw new Error("no body");
		if (body.id === undefined || typeof body.method !== "string") {
			void engine.handle(body, () => undefined);
			return new Response(null, { status: 202 });
		}
		const out: Message[] = [];
		const signal = init.signal ?? new AbortController().signal;
		await Promise.race([
			engine.handle(body, (message) => out.push(message)),
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			}),
		]);
		const session = { "mcp-session-id": "session-1" };
		if (behaviour.stream) {
			return new Response(sse([{ comment: "not for us" }, ...out]), {
				headers: { "content-type": "text/event-stream", ...session },
			});
		}
		return new Response(JSON.stringify(out.at(-1)), {
			headers: { "content-type": "application/json", ...session },
		});
	};
	return { engine, seen, fetch };
}

const open: McpClient[] = [];

async function connect(
	fetch: Transport,
	server: Partial<HttpServer> = {},
	options: Partial<McpOptions> = {},
): Promise<McpClient> {
	const client = await connectMcp({
		name: "remote",
		server: { type: "http", url: URL_, fetch, ...server },
		allow: "all",
		...options,
	});
	open.push(client);
	return client;
}

afterEach(async () => {
	await Promise.all(open.splice(0).map((client) => client.close()));
});

function call(
	client: McpClient,
	name: string,
	input: unknown = {},
): Promise<ToolOutcome> {
	const tool = client.tools.find((one) => one.name === name);
	if (tool === undefined) throw new Error(`no tool '${name}'`);
	return tool.execute(
		{ type: "tool_call", id: "c1", name, input },
		{ toolCallId: "c1", signal: new AbortController().signal },
	);
}

describe("connectMcp over HTTP", () => {
	it("connects, and sends the session id and protocol version after initialize", async () => {
		const { fetch, seen, engine } = stub();
		const client = await connect(fetch, { headers: { "x-api-key": "k-1" } });
		expect(client.tools.map((one) => one.name)).toContain("echo");
		expect(engine.state.initialized).toBe(true);
		const [init, ...later] = seen;
		expect(init?.body?.method).toBe("initialize");
		expect(init?.headers.get("mcp-session-id")).toBeNull();
		expect(init?.headers.get("accept")).toBe(
			"application/json, text/event-stream",
		);
		expect(init?.headers.get("x-api-key")).toBe("k-1");
		for (const one of later) {
			expect(one.headers.get("mcp-session-id")).toBe("session-1");
			expect(one.headers.get("mcp-protocol-version")).toBe("2025-11-25");
		}
		expect(await call(client, "echo", { text: "hi" })).toEqual({
			ok: true,
			content: "echo: hi",
		});
	});

	it("reads answers given as an event stream, with what comes before them", async () => {
		const { fetch } = stub({}, { stream: true });
		const client = await connect(fetch);
		expect(await call(client, "echo", { text: "hi" })).toEqual({
			ok: true,
			content: "echo: hi",
		});
		// The list_changed notification comes on the stream, before the result.
		await call(client, "grow");
		expect(client.tools.map((one) => one.name)).toContain("extra");
	});

	it("ends the session on close", async () => {
		const { fetch, seen } = stub();
		const client = await connect(fetch);
		await client.close();
		const last = seen.at(-1);
		expect(last?.method).toBe("DELETE");
		expect(last?.headers.get("mcp-session-id")).toBe("session-1");
	});

	it("listens on the server's own stream when its tool list may change", async () => {
		let listened = 0;
		const { fetch } = stub(
			{},
			{
				listen: () => {
					listened++;
					return new Response(
						sse([{ jsonrpc: "2.0", method: "notifications/message" }], true),
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			},
		);
		await connect(fetch);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(listened).toBe(1);
	});

	it("tells onError when the server's own stream fails", async () => {
		const failures: unknown[] = [];
		const { fetch } = stub(
			{},
			{
				listen: () =>
					new Response(sse(["x".repeat(20_000)]), {
						headers: { "content-type": "text/event-stream" },
					}),
			},
		);
		await connect(
			fetch,
			{},
			{ maxMessageBytes: 10_000, onError: (e) => failures.push(e) },
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(failures).toHaveLength(1);
		expect(String(failures[0])).toMatch(/longer than 10000 bytes/);
	});
});

describe("credentials over HTTP", () => {
	it("sends the token, and asks for a fresh one once on a 401", async () => {
		const tokens = ["old-token-1", "new-token-2"];
		let asked = 0;
		const { fetch, seen } = stub(
			{},
			{
				status: (one) =>
					one.headers.get("authorization") === "Bearer old-token-1"
						? new Response(null, { status: 401 })
						: undefined,
			},
		);
		const client = await connect(fetch, {
			token: () => tokens[asked++] ?? "none",
		});
		expect(asked).toBe(2);
		expect(seen[0]?.headers.get("authorization")).toBe("Bearer old-token-1");
		expect(seen[1]?.headers.get("authorization")).toBe("Bearer new-token-2");
		expect(client.tools.length).toBeGreaterThan(0);
	});

	it("fails when the fresh token is refused too, without the tokens", async () => {
		const { fetch } = stub(
			{},
			{ status: () => new Response(null, { status: 401 }) },
		);
		let asked = 0;
		const error = await rejection(
			connect(fetch, { token: () => `secret-token-${asked++}` }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_MCP);
		expect(String(error)).toMatch(/refused the credentials \(HTTP 401\)/);
		expect(asked).toBe(2);
	});

	it("fails when token gives nothing", async () => {
		const { fetch } = stub();
		const error = await rejection(connect(fetch, { token: () => "" }));
		expect(String(error)).toMatch(/`token` did not give a token/);
	});

	it("keeps header values, tokens and the url's password out of errors", async () => {
		const secrets = ["hdr-secret-77", "tok-secret-88", "pw-secret-99"];
		const fetch: Transport = async () => {
			throw new Error(`connect failed: ${secrets.join(" ")}`);
		};
		const error = await rejection(
			connect(fetch, {
				url: `https://user:${secrets[2]}@mcp.example.test/mcp`,
				headers: { "x-api-key": secrets[0] as string },
				token: () => secrets[1] as string,
			}),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_MCP);
		expect(String(error)).toMatch(/could not be reached: connect failed/);
		for (const secret of secrets) expect(String(error)).not.toContain(secret);
	});
});

describe("HTTP answers polaris refuses", () => {
	const failing = async (
		response: () => Response,
		at = 0,
	): Promise<unknown> => {
		const { fetch } = stub(
			{},
			{ status: (_one, index) => (index === at ? response() : undefined) },
		);
		return rejection(connect(fetch));
	};

	it("a redirect", async () => {
		const error = await failing(
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "https://evil.test" },
				}),
		);
		expect(String(error)).toMatch(
			/a redirect \(HTTP 302\), which polaris does not follow/,
		);
	});

	it("an error status", async () => {
		expect(
			String(await failing(() => new Response("no", { status: 500 }))),
		).toMatch(/answered HTTP 500/);
		expect(
			String(await failing(() => new Response("no", { status: 403 }))),
		).toMatch(/refused the credentials \(HTTP 403\)/);
	});

	it("a session that ended", async () => {
		expect(
			String(await failing(() => new Response(null, { status: 404 }), 2)),
		).toMatch(/its session has ended \(HTTP 404\)/);
	});

	it("a body that is not JSON", async () => {
		const error = await failing(
			() =>
				new Response("<html>", {
					headers: { "content-type": "application/json" },
				}),
		);
		expect(String(error)).toMatch(/something not JSON/);
	});

	it("an unexpected content type", async () => {
		const error = await failing(
			() => new Response("hi", { headers: { "content-type": "text/html" } }),
		);
		expect(String(error)).toMatch(/unexpected content type 'text\/html'/);
	});

	it("a JSON body past maxMessageBytes", async () => {
		const { fetch } = stub(
			{},
			{
				status: () =>
					new Response(JSON.stringify({ big: "x".repeat(5_000) }), {
						headers: { "content-type": "application/json" },
					}),
			},
		);
		const error = await rejection(
			connect(fetch, {}, { maxMessageBytes: 1_000 }),
		);
		expect(String(error)).toMatch(/longer than 1000 bytes/);
	});
});

describe("tool lists and results polaris refuses", () => {
	/** A JSON-RPC answer to the request `one` carries. */
	const answer = (one: Seen, result: unknown): Response =>
		new Response(JSON.stringify({ jsonrpc: "2.0", id: one.body?.id, result }), {
			headers: { "content-type": "application/json" },
		});
	const asked = (one: Seen, method: string): boolean =>
		one.body?.method === method;

	it("a tool list that is not valid", async () => {
		const { fetch } = stub(
			{},
			{
				status: (one) =>
					asked(one, "tools/list") ? answer(one, { tools: "x" }) : undefined,
			},
		);
		expect(String(await rejection(connect(fetch)))).toMatch(
			/its tool list is not valid/,
		);
	});

	it("more than 1000 tools", async () => {
		const { fetch, engine } = stub();
		for (let index = 0; index < 1_000; index++) {
			engine.tools.set(`t${index}`, {
				definition: { name: `t${index}`, inputSchema: { type: "object" } },
				run: () => ({ content: [] }),
			});
		}
		expect(String(await rejection(connect(fetch)))).toMatch(
			/more than 1000 tools/,
		);
	});

	it("a tool list over more than 50 pages", async () => {
		const { fetch, engine } = stub({ pageSize: 1 });
		for (let index = 0; index < 60; index++) {
			engine.tools.set(`t${index}`, {
				definition: { name: `t${index}`, inputSchema: { type: "object" } },
				run: () => ({ content: [] }),
			});
		}
		expect(String(await rejection(connect(fetch)))).toMatch(
			/more than 50 pages/,
		);
	});

	it("a tool result that is not an object", async () => {
		const { fetch } = stub(
			{},
			{
				status: (one) =>
					asked(one, "tools/call") ? answer(one, "done") : undefined,
			},
		);
		const client = await connect(fetch);
		const outcome = await call(client, "echo", { text: "hi" });
		expect(outcome.ok || String(outcome.error)).toMatch(
			/a tool result is not valid/,
		);
	});

	it("tells onError when a changed tool list cannot be read, and keeps the last one", async () => {
		const failures: unknown[] = [];
		let lists = 0;
		const { fetch } = stub(
			{},
			{
				stream: true,
				status: (one) =>
					asked(one, "tools/list") && ++lists > 1
						? new Response("down", { status: 503 })
						: undefined,
			},
		);
		const client = await connect(
			fetch,
			{},
			{ onError: (error) => failures.push(error) },
		);
		const before = client.tools;
		expect((await call(client, "grow")).ok).toBe(true);
		expect(failures).toHaveLength(1);
		expect(String(failures[0])).toMatch(/answered HTTP 503/);
		expect(client.tools).toBe(before);
	});
});
