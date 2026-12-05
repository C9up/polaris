/**
 * Server-side tools (code execution, skills, MCP servers that the provider
 * calls itself), through the Anthropic driver and the real SDK with `fetch`
 * stubbed, and refused by the drivers that cannot run them.
 */

import { describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import type { ExchangeEntry } from "../src/log.js";
import { Polaris } from "../src/Polaris.js";
import type { AnthropicConfig } from "../src/providers.js";
import { providers } from "../src/providers.js";
import { addUsage, createResponse, NO_USAGE } from "../src/response.js";
import { FakeProvider } from "../src/testing/FakeProvider.js";
import type {
	ChatRequest,
	ServerTools,
	StreamEvent,
	Transport,
} from "../src/types.js";
import { ask, rejection } from "./helpers.js";

const MODEL = "claude-test-model";
const KEY = "sk-ant-config-key-0001";
const MCP_TOKEN = "mcp-token-secret-0001";
const CONTAINER = {
	id: "container_011",
	expires_at: "2026-12-05T12:00:00Z",
	skills: [],
};

interface Sent {
	readonly headers: Headers;
	readonly body: Record<string, unknown>;
}

function stub(...responses: (() => Response)[]) {
	const sent: Sent[] = [];
	const fetch: Transport = async (_input, init) => {
		const body: unknown = JSON.parse(
			typeof init?.body === "string" ? init.body : "{}",
		);
		sent.push({
			headers: new Headers(init?.headers),
			body: isRecord(body) ? body : {},
		});
		const next = responses.shift();
		if (!next) throw new Error("no response left in the stub");
		return next();
	};
	return { fetch, sent };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(body: unknown, status = 200) {
	return () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json", "request-id": "req_1" },
		});
}

function message(
	content: unknown[],
	options: {
		stopReason?: string;
		container?: unknown;
		serverToolUse?: unknown;
	} = {},
) {
	return {
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: MODEL,
		content,
		stop_reason: options.stopReason ?? "end_turn",
		stop_sequence: null,
		container: options.container ?? null,
		usage: {
			input_tokens: 10,
			output_tokens: 20,
			...(options.serverToolUse !== undefined
				? { server_tool_use: options.serverToolUse }
				: {}),
		},
	};
}

const DONE = message([{ type: "text", text: "Done.", citations: null }]);

function claude(fetch: Transport, config: Partial<AnthropicConfig> = {}) {
	return new Polaris({
		providers: {
			claude: providers.anthropic({ model: MODEL, apiKey: KEY, ...config }),
		},
		fetch,
	}).use("claude");
}

function withServer(
	server: ServerTools,
	text = "Make the sheet.",
): ChatRequest {
	return { ...ask(text), server };
}

const XLSX = { source: "anthropic", id: "xlsx" } as const;
const CRM = {
	name: "crm",
	url: "https://mcp.example.test/sse",
	authorizationToken: MCP_TOKEN,
};

describe("Anthropic server-side skills", () => {
	it("loads the skills into the code execution container, and adds its tool", async () => {
		const { fetch, sent } = stub(json(DONE));
		await claude(fetch).chat(
			withServer({
				skills: [
					XLSX,
					{ source: "custom", id: "skill_01abc", version: "skver_02" },
				],
			}),
		);
		const body = sent[0]?.body;
		expect(body?.container).toEqual({
			skills: [
				{ type: "anthropic", skill_id: "xlsx", version: "latest" },
				{ type: "custom", skill_id: "skill_01abc", version: "skver_02" },
			],
		});
		expect(body?.tools).toEqual([
			{ type: "code_execution_20260521", name: "code_execution" },
		]);
		expect(body?.mcp_servers).toBeUndefined();
		expect(sent[0]?.headers.get("anthropic-beta")).toBeNull();
	});

	it("sends code execution alone, without a container field", async () => {
		const { fetch, sent } = stub(json(DONE));
		await claude(fetch).chat(withServer({ codeExecution: true }));
		expect(sent[0]?.body.container).toBeUndefined();
		expect(sent[0]?.body.tools).toEqual([
			{ type: "code_execution_20260521", name: "code_execution" },
		]);
	});

	it("keeps the application's tools beside the server's", async () => {
		const { fetch, sent } = stub(json(DONE));
		await claude(fetch).chat({
			...withServer({ skills: [XLSX] }),
			tools: [
				{
					name: "lookup",
					description: "Find a canton",
					inputSchema: { type: "object" },
				},
			],
		});
		expect(sent[0]?.body.tools).toEqual([
			{
				name: "lookup",
				description: "Find a canton",
				input_schema: { type: "object" },
			},
			{ type: "code_execution_20260521", name: "code_execution" },
		]);
	});

	it("works in a given container again, with or without skills", async () => {
		const { fetch, sent } = stub(json(DONE), json(DONE));
		const client = claude(fetch);
		await client.chat(withServer({ skills: [XLSX], container: "container_9" }));
		await client.chat(withServer({ codeExecution: true, container: "c_9" }));
		expect(sent[0]?.body.container).toEqual({
			id: "container_9",
			skills: [{ type: "anthropic", skill_id: "xlsx", version: "latest" }],
		});
		expect(sent[1]?.body.container).toBe("c_9");
	});

	it("takes the config's server tools, each one a request sets replacing it", async () => {
		const { fetch, sent } = stub(json(DONE), json(DONE));
		const client = claude(fetch, {
			server: { skills: [XLSX], mcpServers: [CRM] },
		});
		await client.chat(ask());
		await client.chat(
			withServer({ skills: [{ source: "anthropic", id: "pptx" }] }),
		);
		expect(sent[0]?.body.container).toMatchObject({
			skills: [{ skill_id: "xlsx" }],
		});
		expect(sent[0]?.body.mcp_servers).toHaveLength(1);
		expect(sent[1]?.body.container).toMatchObject({
			skills: [{ skill_id: "pptx" }],
		});
		// Not set by the request: the config's stays.
		expect(sent[1]?.body.mcp_servers).toHaveLength(1);
	});

	it("refuses more than 20 skills, and a tool named like code execution", async () => {
		const { fetch, sent } = stub();
		const client = claude(fetch);
		const many = Array.from({ length: 21 }, (_, index) => ({
			source: "custom" as const,
			id: `skill_${index}`,
		}));
		const tooMany = await rejection(client.chat(withServer({ skills: many })));
		expect(tooMany).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(String(tooMany)).toContain("at most 20 skills");

		const clash = await rejection(
			client.chat({
				...withServer({ codeExecution: true }),
				tools: [
					{
						name: "code_execution",
						description: "Mine",
						inputSchema: { type: "object" },
					},
				],
			}),
		);
		expect(clash).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(String(clash)).toContain("code execution tool");
		expect(sent).toHaveLength(0);
	});
});

describe("Anthropic MCP connector", () => {
	it("sends each server with its toolset, and turns its beta on", async () => {
		const { fetch, sent } = stub(json(DONE));
		await claude(fetch, {
			betas: ["mcp-client-2025-11-20", "other-beta"],
		}).chat(
			withServer({
				mcpServers: [
					CRM,
					{
						name: "docs",
						url: "https://docs.example.test/mcp",
						tools: ["search", "read"],
					},
				],
			}),
		);
		const body = sent[0]?.body;
		expect(body?.mcp_servers).toEqual([
			{
				type: "url",
				name: "crm",
				url: "https://mcp.example.test/sse",
				authorization_token: MCP_TOKEN,
			},
			{ type: "url", name: "docs", url: "https://docs.example.test/mcp" },
		]);
		expect(body?.tools).toEqual([
			{ type: "mcp_toolset", mcp_server_name: "crm" },
			{
				type: "mcp_toolset",
				mcp_server_name: "docs",
				default_config: { enabled: false },
				configs: { search: { enabled: true }, read: { enabled: true } },
			},
		]);
		// Once, though the config names it too.
		expect(sent[0]?.headers.get("anthropic-beta")).toBe(
			"mcp-client-2025-11-20,other-beta",
		);
	});

	it.each([
		[
			{ mcpServers: [{ name: "crm", url: "http://mcp.example.test" }] },
			"https://",
		],
		[{ mcpServers: [{ name: "crm", url: "not a url" }] }, "https://"],
		[{ mcpServers: [CRM, CRM] }, "two MCP servers are named 'crm'"],
		[{ mcpServers: [{ name: " ", url: CRM.url }] }, "needs a `name`"],
		[{ mcpServers: [{ ...CRM, tools: [""] }] }, "a tool without a name"],
		[{ skills: [{ source: "anthropic", id: "" }] }, "needs an `id`"],
		[{ skills: [{ ...XLSX, version: "" }] }, "empty `version`"],
		[{ container: "" }, "container id"],
	] satisfies [ServerTools, string][])(
		"refuses a malformed request before sending it (%#)",
		async (server, problem) => {
			const { fetch, sent } = stub();
			const error = await rejection(claude(fetch).chat(withServer(server)));
			expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
			expect(String(error)).toContain(problem);
			expect(sent).toHaveLength(0);
		},
	);

	it("refuses a skill from an unknown source", async () => {
		const { fetch } = stub();
		const error = await rejection(
			claude(fetch).chat(
				withServer({
					skills: [{ ...XLSX, source: JSON.parse('"openai"') }],
				}),
			),
		);
		expect(String(error)).toContain("'anthropic' or 'custom'");
	});

	it("refuses a malformed config when the driver is built", () => {
		const { fetch } = stub();
		expect(() =>
			claude(fetch, {
				server: { mcpServers: [{ name: "crm", url: "ftp://x" }] },
			}),
		).toThrow(
			expect.objectContaining({
				code: "E_POLARIS_INVALID_CONFIG",
				message: expect.stringContaining("Anthropic driver's MCP server 'crm'"),
			}),
		);
	});

	it("keeps the MCP token out of errors, from the request or the config", async () => {
		const echo = json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: `bad token ${MCP_TOKEN}`,
				},
			},
			400,
		);
		const fromRequest = stub(echo);
		const requestError = await rejection(
			claude(fromRequest.fetch).chat(withServer({ mcpServers: [CRM] })),
		);
		expect(String(requestError)).not.toContain(MCP_TOKEN);

		const fromConfig = stub(echo);
		const configError = await rejection(
			claude(fromConfig.fetch, { server: { mcpServers: [CRM] } }).chat(ask()),
		);
		expect(String(configError)).not.toContain(MCP_TOKEN);
	});

	it("keeps the MCP token out of a content log", async () => {
		const entries: ExchangeEntry[] = [];
		const { fetch } = stub(json(DONE));
		const client = new Polaris({
			providers: {
				claude: providers.anthropic({ model: MODEL, apiKey: KEY }),
			},
			fetch,
			log: { content: true, handler: (entry) => void entries.push(entry) },
		}).use("claude");
		await client.chat(
			withServer({
				mcpServers: [CRM, { ...CRM, name: "b", authorizationToken: undefined }],
			}),
		);
		expect(JSON.stringify(entries)).not.toContain(MCP_TOKEN);
		expect(entries[0]?.request).toMatchObject({
			server: {
				mcpServers: [{ authorizationToken: "[redacted]" }, { name: "b" }],
			},
		});
	});
});

describe("Server tools in the response", () => {
	const ranCode = [
		{
			type: "server_tool_use",
			id: "srvtoolu_1",
			name: "bash_code_execution",
			input: { command: "python make_sheet.py" },
		},
		{
			type: "bash_code_execution_tool_result",
			tool_use_id: "srvtoolu_1",
			content: {
				type: "bash_code_execution_result",
				stdout: "ok",
				stderr: "",
				return_code: 0,
				content: [{ type: "bash_code_execution_output", file_id: "file_1" }],
			},
		},
		{
			type: "mcp_tool_use",
			id: "mcptoolu_1",
			name: "find_client",
			server_name: "crm",
			input: { q: "Dupont" },
		},
		{
			type: "mcp_tool_result",
			tool_use_id: "mcptoolu_1",
			is_error: false,
			content: [{ type: "text", text: "Dupont SA" }],
		},
		{ type: "text", text: "Here is the sheet.", citations: null },
	];

	it("reports the counters, the container, and the blocks as provider parts", async () => {
		const { fetch } = stub(
			json(
				message(ranCode, {
					container: CONTAINER,
					serverToolUse: {
						code_execution_requests: 2,
						web_search_requests: 0,
						web_fetch_requests: -1,
					},
				}),
			),
		);
		const response = await claude(fetch).chat(withServer({ skills: [XLSX] }));
		expect(response.usage).toEqual({
			inputTokens: 10,
			outputTokens: 20,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			// A counter that cannot be one is left out; the tokens stay known.
			serverToolUse: { codeExecutionRequests: 2, webSearchRequests: 0 },
		});
		expect(response.usageUnknown).toBeUndefined();
		expect(response.container).toEqual({
			id: "container_011",
			expiresAt: "2026-12-05T12:00:00Z",
		});
		expect(response.toolCalls).toEqual([]);
		expect(response.text).toBe("Here is the sheet.");
		expect(response.message.content.map((part) => part.type)).toEqual([
			"provider",
			"provider",
			"provider",
			"provider",
			"text",
		]);
	});

	it("leaves out a container without an id, and counters that are not an object", async () => {
		const { fetch } = stub(
			json(
				message([{ type: "text", text: "x", citations: null }], {
					container: { id: "" },
					serverToolUse: "many",
				}),
			),
			json(
				message([{ type: "text", text: "x", citations: null }], {
					container: { id: "c_1", expires_at: 5 },
				}),
			),
		);
		const client = claude(fetch);
		const first = await client.chat(withServer({ codeExecution: true }));
		expect(first.container).toBeUndefined();
		expect(first.usage.serverToolUse).toBeUndefined();
		const second = await client.chat(withServer({ codeExecution: true }));
		expect(second.container).toEqual({ id: "c_1" });
	});

	it("runs on in the same container across a paused turn, and sends its blocks back", async () => {
		const { fetch, sent } = stub(
			json(
				message(ranCode.slice(0, 2), {
					stopReason: "pause_turn",
					container: CONTAINER,
					serverToolUse: { code_execution_requests: 1 },
				}),
			),
			json(
				message([{ type: "text", text: "Done.", citations: null }], {
					container: CONTAINER,
					serverToolUse: { code_execution_requests: 2, web_fetch_requests: 1 },
				}),
			),
		);
		const result = await claude(fetch).run({
			...withServer({ skills: [XLSX] }),
			tools: [],
		});
		expect(result.steps).toBe(2);
		expect(sent[1]?.body.container).toEqual({
			id: "container_011",
			skills: [{ type: "anthropic", skill_id: "xlsx", version: "latest" }],
		});
		// The server's blocks go back as Claude wrote them.
		expect(sent[1]?.body.messages).toEqual([
			{ role: "user", content: "Make the sheet." },
			{ role: "assistant", content: ranCode.slice(0, 2) },
		]);
		expect(result.usage.serverToolUse).toEqual({
			codeExecutionRequests: 3,
			webFetchRequests: 1,
		});
	});

	it("carries the container when the skills come from the config", async () => {
		const { fetch, sent } = stub(
			json(message([], { stopReason: "pause_turn", container: CONTAINER })),
			json(DONE),
		);
		await claude(fetch, { server: { skills: [XLSX] } }).run({
			...ask(),
			tools: [],
		});
		expect(sent[1]?.body.container).toMatchObject({ id: "container_011" });
	});

	it("streams them too: the done response has the container and the counters", async () => {
		const events = [
			{
				type: "message_start",
				message: { ...message([]), stop_reason: null, container: null },
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "", citations: null },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Sheet ready." },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: {
					stop_reason: "end_turn",
					stop_sequence: null,
					container: CONTAINER,
				},
				usage: {
					output_tokens: 20,
					server_tool_use: { code_execution_requests: 1 },
				},
			},
			{ type: "message_stop" },
		];
		const { fetch } = stub(() => {
			const encoder = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					for (const event of events) {
						controller.enqueue(
							encoder.encode(
								`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
							),
						);
					}
					controller.close();
				},
			});
			return new Response(body, {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const seen: StreamEvent[] = [];
		for await (const event of claude(fetch).stream(
			withServer({ skills: [XLSX] }),
		)) {
			seen.push(event);
		}
		const done = seen.at(-1);
		expect(done?.type).toBe("done");
		if (done?.type !== "done") throw new Error("no done event");
		expect(done.response.container?.id).toBe("container_011");
		expect(done.response.usage.serverToolUse).toEqual({
			codeExecutionRequests: 1,
		});
	});
});

describe("Server tools elsewhere", () => {
	it("the OpenAI-compatible driver refuses them, before sending anything", async () => {
		let called = false;
		const polaris = new Polaris({
			providers: {
				local: providers.openaiCompatible({
					baseURL: "https://llm.example.test/v1/",
					model: "default-model",
					// A config cannot turn them on: the driver has nowhere to send them.
					features: JSON.parse('{"serverTools": true}'),
				}),
			},
			fetch: async () => {
				called = true;
				return new Response("{}");
			},
		});
		const error = await rejection(
			polaris.use("local").chat(withServer({ skills: [XLSX] })),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_UNSUPPORTED);
		expect(String(error)).toContain(
			"the provider 'openai-compatible' does not support server-side tools",
		);
		expect(called).toBe(false);
	});

	it("the fake provider takes them, so an application can test with them", async () => {
		const fake = new FakeProvider().reply("ok");
		const polaris = new Polaris({
			providers: { main: () => fake.driver("main") },
		});
		const response = await polaris
			.use("main")
			.chat(withServer({ mcpServers: [CRM] }));
		expect(response.text).toBe("ok");
		expect(fake.calls[0]?.request).toMatchObject({
			server: { mcpServers: [{ name: "crm" }] },
		});
	});

	it("counters add up, one side or both", () => {
		const one = { ...NO_USAGE, serverToolUse: { codeExecutionRequests: 1 } };
		expect(addUsage(NO_USAGE, one).serverToolUse).toEqual({
			codeExecutionRequests: 1,
		});
		expect(addUsage(one, NO_USAGE).serverToolUse).toEqual({
			codeExecutionRequests: 1,
		});
		expect(addUsage(NO_USAGE, NO_USAGE)).not.toHaveProperty("serverToolUse");
		expect(
			createResponse({
				id: "r",
				provider: "p",
				model: "m",
				content: [],
				stopReason: "end",
				usage: { inputTokens: 1, outputTokens: 1, serverToolUse: {} },
			}).usage,
		).not.toHaveProperty("serverToolUse");
	});
});
