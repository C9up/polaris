/**
 * The Anthropic driver against the real SDK, with `fetch` stubbed: requests
 * are read as the SDK sent them, and responses and event streams are written
 * in the API's own shapes. No request leaves the process.
 */

import { describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import type { AnthropicConfig } from "../src/providers.js";
import { providers } from "../src/providers.js";
import { defineTool } from "../src/tools.js";
import type { ChatRequest, StreamEvent, Transport } from "../src/types.js";
import { ask, exposed, rejection } from "./helpers.js";

const MODEL = "claude-test-model";
const KEY = "sk-ant-config-key-0001";

interface Sent {
	readonly url: string;
	readonly headers: Headers;
	readonly body: Record<string, unknown>;
	readonly signal: AbortSignal | null | undefined;
}

/** A `fetch` that answers each request with the next response in line. */
function stub(...responses: (() => Response | Promise<Response>)[]) {
	const sent: Sent[] = [];
	const fetch: Transport = async (input, init) => {
		const text = typeof init?.body === "string" ? init.body : "{}";
		const body: unknown = JSON.parse(text);
		sent.push({
			url: String(input),
			headers: new Headers(init?.headers),
			body: isRecord(body) ? body : {},
			signal: init?.signal,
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

function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
) {
	return () =>
		new Response(JSON.stringify(body), {
			status,
			headers: {
				"content-type": "application/json",
				"request-id": "req_test_1",
				...headers,
			},
		});
}

function apiError(
	status: number,
	type: string,
	headers: Record<string, string> = {},
) {
	return json(
		{ type: "error", error: { type, message: `${type} happened` } },
		status,
		headers,
	);
}

function message(content: unknown[], stopReason = "end_turn") {
	return {
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: MODEL,
		content,
		stop_reason: stopReason,
		stop_sequence: null,
		stop_details: null,
		container: null,
		context_management: null,
		diagnostics: null,
		usage: {
			input_tokens: 10,
			output_tokens: 20,
			cache_read_input_tokens: 3,
			cache_creation_input_tokens: 2,
		},
	};
}

/** A server-sent event stream, as the Messages API writes it. */
function sse(events: Record<string, unknown>[], keepOpen = false) {
	return () => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const event of events) {
					controller.enqueue(
						encoder.encode(
							`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
						),
					);
				}
				if (!keepOpen) controller.close();
			},
		});
		return new Response(body, {
			headers: {
				"content-type": "text/event-stream",
				"request-id": "req_stream",
			},
		});
	};
}

function claude(
	fetch: Transport,
	config: Partial<AnthropicConfig> = {},
	options: { maxResponseBytes?: number } = {},
) {
	return new Polaris({
		providers: {
			claude: providers.anthropic({
				model: MODEL,
				apiKey: KEY,
				maxRetries: 2,
				...config,
			}),
		},
		fetch,
		...options,
	}).use("claude");
}

const THINKING = {
	type: "thinking",
	thinking: "Check the canton first.",
	signature: "sig-abc",
};
const TEXT = {
	type: "text",
	text: "Geneva taxes at source.",
	citations: [
		{
			type: "web_search_result_location",
			url: "https://ge.ch",
			title: "GE",
			encrypted_index: "e1",
			cited_text: "taxed",
		},
	],
};
const TOOL_USE = {
	type: "tool_use",
	id: "toolu_1",
	name: "lookup",
	input: { canton: "GE" },
};
const SERVER_TOOL = {
	type: "server_tool_use",
	id: "srvtoolu_1",
	name: "web_search",
	input: { query: "impôt source" },
};

describe("Anthropic request", () => {
	it("sends the request in the API's shape, with the configured model and key", async () => {
		const { fetch, sent } = stub(
			json(message([{ type: "text", text: "ok", citations: null }])),
		);
		const request: ChatRequest = {
			system: "Answer briefly.",
			messages: [
				{ role: "user", content: "Where do I pay tax?" },
				{
					role: "assistant",
					content: [
						{
							type: "tool_call",
							id: "toolu_0",
							name: "lookup",
							input: { canton: "VD" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							toolCallId: "toolu_0",
							content: "Vaud",
							isError: false,
						},
						{ type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" },
						{ type: "text", text: "And here?" },
					],
				},
			],
			tools: [
				{
					name: "lookup",
					description: "Find a canton rule",
					inputSchema: {
						properties: { canton: { type: "string" } },
						required: ["canton"],
					},
				},
			],
			toolChoice: "auto",
			stopSequences: ["END"],
			effort: "low",
			output: {
				name: "answer",
				schema: { type: "object", properties: { canton: { type: "string" } } },
			},
		};

		await claude(fetch).chat(request);

		const first = sent[0];
		if (!first) throw new Error("nothing was sent");
		const { url, headers, body } = first;
		expect(new URL(url).pathname).toBe("/v1/messages");
		// SDK 1.x sends the key as a bearer token.
		expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(headers.get("anthropic-beta")).toBeNull();
		expect(body).toEqual({
			model: MODEL,
			max_tokens: 16_000,
			system: "Answer briefly.",
			stream: false,
			messages: [
				{ role: "user", content: "Where do I pay tax?" },
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "toolu_0",
							name: "lookup",
							input: { canton: "VD" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_0", content: "Vaud" },
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "iVBORw0KGgo=",
							},
						},
						{ type: "text", text: "And here?" },
					],
				},
			],
			tools: [
				{
					name: "lookup",
					description: "Find a canton rule",
					input_schema: {
						type: "object",
						properties: { canton: { type: "string" } },
						required: ["canton"],
					},
				},
			],
			tool_choice: { type: "auto" },
			stop_sequences: ["END"],
			output_config: {
				effort: "low",
				format: {
					type: "json_schema",
					schema: {
						type: "object",
						properties: { canton: { type: "string" } },
						additionalProperties: false,
					},
				},
			},
		});
	});

	it("sends a JSON Schema tool's schema as it was given", async () => {
		const inputSchema = {
			type: "object",
			properties: {
				canton: { $ref: "#/$defs/canton" },
				year: { anyOf: [{ type: "integer", minimum: 2000 }, { type: "null" }] },
			},
			required: ["canton"],
			additionalProperties: false,
			$defs: { canton: { type: "string", pattern: "^[A-Z]{2}$" } },
		};
		const tool = defineTool({
			name: "lookup",
			description: "Find a canton rule",
			inputSchema,
			run: () => "",
		});
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch).chat({ ...ask(), tools: [tool.definition] });
		expect(sent[0]?.body.tools).toEqual([
			{
				name: "lookup",
				description: "Find a canton rule",
				input_schema: inputSchema,
			},
		]);
	});

	it("rewrites an output schema into what Claude's structured output takes", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch).chat({
			...ask(),
			output: {
				name: "profile",
				schema: {
					type: "object",
					properties: { canton: { type: "string", minLength: 2 } },
					required: ["canton"],
				},
			},
		});
		expect(sent[0]?.body.output_config).toEqual({
			format: {
				type: "json_schema",
				schema: {
					type: "object",
					properties: {
						canton: { type: "string", description: "{minLength: 2}" },
					},
					additionalProperties: false,
					required: ["canton"],
				},
			},
		});
	});

	it("refuses an output schema Claude cannot take", async () => {
		const { fetch, sent } = stub();
		await expect(
			claude(fetch).chat({
				...ask(),
				output: {
					name: "x",
					schema: { type: "object", properties: { any: {} } },
				},
			}),
		).rejects.toThrow(/output schema cannot be sent to Claude/);
		expect(sent).toHaveLength(0);
	});

	it("marks a negative usage unknown, so it cannot be priced as a credit", async () => {
		const { fetch } = stub(
			json({
				...message([TEXT]),
				usage: { input_tokens: -1_000_000, output_tokens: 20 },
			}),
		);
		const response = await claude(fetch).chat(ask());
		expect(response.usageUnknown).toBe(true);
		expect(response.usage.inputTokens).toBe(0);
		expect(response.usage.outputTokens).toBe(20);
	});

	it.each([
		["empty usage", {}],
		["no output count", { input_tokens: 50 }],
	])(
		"marks %s unknown, so a gateway's reply is not priced as free",
		async (_case, usage) => {
			const { fetch } = stub(json({ ...message([TEXT]), usage }));
			const response = await claude(fetch).chat(ask());
			expect(response.usageUnknown).toBe(true);
		},
	);

	it("keeps a usage without cache counts known", async () => {
		const { fetch } = stub(
			json({
				...message([TEXT]),
				usage: { input_tokens: 5, output_tokens: 7 },
			}),
		);
		const response = await claude(fetch).chat(ask());
		expect(response.usageUnknown).toBeUndefined();
		expect(response.usage).toEqual({
			inputTokens: 5,
			outputTokens: 7,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
	});

	it("uses the call's own key instead of the configured one", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch).chat(ask(), { apiKey: "sk-ant-account-0002" });
		expect(sent[0]?.headers.get("authorization")).toBe(
			"Bearer sk-ant-account-0002",
		);
	});

	it("turns the refusal fallback on with its beta, next to the configured betas", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch, {
			fallbacks: "default",
			betas: ["context-1m-2025-08-07"],
		}).chat(ask());
		expect(sent[0]?.body.fallbacks).toBe("default");
		expect(sent[0]?.headers.get("anthropic-beta")).toBe(
			"context-1m-2025-08-07,server-side-fallback-2026-07-01",
		);
	});

	it("passes providerOptions.anthropic through as request fields", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch).chat({
			...ask(),
			providerOptions: {
				anthropic: { thinking: { type: "adaptive", display: "summarized" } },
				other: { x: 1 },
			},
		});
		expect(sent[0]?.body.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
		});
		expect(sent[0]?.body.x).toBeUndefined();
	});

	it("asks Claude to cache the request with the neutral option, and lets providerOptions refine it", async () => {
		const { fetch, sent } = stub(
			json(message([])),
			json(message([])),
			json(message([])),
		);
		const c = claude(fetch);
		await c.chat(ask());
		await c.chat({ ...ask(), cache: true });
		await c.chat({
			...ask(),
			cache: true,
			providerOptions: {
				anthropic: { cache_control: { type: "ephemeral", ttl: "1h" } },
			},
		});
		expect(sent[0]?.body.cache_control).toBeUndefined();
		expect(sent[1]?.body.cache_control).toEqual({ type: "ephemeral" });
		expect(sent[2]?.body.cache_control).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
	});

	it("keeps a run's cached prefix as it was with inactive tools, and grows it when tools are added", async () => {
		const lookup = defineTool({
			name: "lookup",
			description: "Look a canton up",
			inputSchema: { type: "object", properties: {} },
			run: () => "GE",
		});
		const loader = (inactive: boolean) =>
			defineTool({
				name: "load",
				description: "Load the canton tools",
				inputSchema: { type: "object", properties: {} },
				run: (_input, { addTools }) => {
					addTools([lookup]);
					return inactive ? "loaded" : "added";
				},
			});
		const use = (id: string, name: string) => ({
			type: "tool_use",
			id,
			name,
			input: {},
		});
		const names = (body: Record<string, unknown>) =>
			(body.tools as { name: string }[]).map((tool) => tool.name);

		for (const inactive of [false, true]) {
			const { fetch, sent } = stub(
				json(message([use("toolu_1", "load")], "tool_use")),
				json(message([use("toolu_2", "lookup")], "tool_use")),
				json(message([])),
			);
			const result = await claude(fetch).run({
				...ask(),
				cache: true,
				tools: [loader(inactive)],
				...(inactive ? { inactiveTools: [lookup] } : {}),
			});
			expect(result.steps).toBe(3);
			for (const request of sent) {
				expect(request.body.cache_control).toEqual({ type: "ephemeral" });
			}
			expect(sent.map((request) => names(request.body))).toEqual(
				inactive
					? [
							["load", "lookup"],
							["load", "lookup"],
							["load", "lookup"],
						]
					: [["load"], ["load", "lookup"], ["load", "lookup"]],
			);
		}
	});

	it("prices cache reads and writes at their own rates", async () => {
		const { fetch } = stub(
			json({
				...message([{ type: "text", text: "ok", citations: null }]),
				usage: {
					input_tokens: 100,
					output_tokens: 10,
					cache_read_input_tokens: 4_000,
					cache_creation_input_tokens: 1_000,
				},
			}),
		);
		const response = await new Polaris({
			providers: { claude: providers.anthropic({ model: MODEL, apiKey: KEY }) },
			pricing: {
				currency: "USD",
				models: {
					[MODEL]: {
						input: "4",
						output: "20",
						cacheRead: "0.4",
						cacheWrite: "5",
					},
				},
			},
			fetch,
		})
			.use("claude")
			.chat({ ...ask(), cache: true });
		expect(response.usage).toEqual({
			inputTokens: 100,
			outputTokens: 10,
			cacheReadTokens: 4_000,
			cacheWriteTokens: 1_000,
		});
		// 100 * 4 + 10 * 20 + 4000 * 0.4 + 1000 * 5 = 7200, per million.
		expect(response.cost).toEqual({ amount: "0.0072", currency: "USD" });
	});

	it("refuses provider options that are not an object, and a tool schema that is not an object", async () => {
		const { fetch, sent } = stub();
		const c = claude(fetch);
		await expect(
			c.chat({ ...ask(), providerOptions: { anthropic: "fast" } }),
		).rejects.toThrow(errors.E_POLARIS_INVALID_REQUEST);
		await expect(
			c.chat({
				...ask(),
				tools: [
					{ name: "list", description: "", inputSchema: { type: "array" } },
				],
			}),
		).rejects.toThrow(/tool 'list' must describe an object/);
		expect(sent).toHaveLength(0);
	});

	it("refuses a config without a model", () => {
		const polaris = new Polaris({
			providers: { claude: providers.anthropic({ model: " " }) },
		});
		expect(() => polaris.use("claude")).toThrow(
			errors.E_POLARIS_INVALID_CONFIG,
		);
	});
});

describe("Anthropic embeddings", () => {
	it("says it does not embed: Claude has no embedding model", async () => {
		const { fetch, sent } = stub();
		const c = claude(fetch);
		expect(c.features.embeddings).toBe(false);
		await expect(c.embed({ inputs: ["x"] })).rejects.toThrow(
			/'anthropic' does not support embeddings/,
		);
		expect(sent).toHaveLength(0);
	});
});

describe("Anthropic response", () => {
	it("reads every block, keeping each one's origin", async () => {
		const { fetch } = stub(
			json(message([THINKING, TEXT, SERVER_TOOL, TOOL_USE], "tool_use")),
		);
		const response = await claude(fetch).chat(ask());

		expect(response.provider).toBe("anthropic");
		expect(response.model).toBe(MODEL);
		expect(response.text).toBe("Geneva taxes at source.");
		expect(
			response.toolCalls.map(({ id, name, input }) => ({ id, name, input })),
		).toEqual([{ id: "toolu_1", name: "lookup", input: { canton: "GE" } }]);
		expect(response.message.content.map((part) => part.type)).toEqual([
			"reasoning",
			"text",
			"provider",
			"tool_call",
		]);
		expect(response.message.content[0]).toMatchObject({
			text: "Check the canton first.",
			origin: { provider: "anthropic", block: THINKING },
		});
		expect(response.stopReason).toBe("tool_use");
		expect(response.usage).toEqual({
			inputTokens: 10,
			outputTokens: 20,
			cacheReadTokens: 3,
			cacheWriteTokens: 2,
		});
	});

	it.each([
		["end_turn", "end"],
		["max_tokens", "max_tokens"],
		["model_context_window_exceeded", "max_tokens"],
		["stop_sequence", "stop_sequence"],
		["tool_use", "tool_use"],
		["pause_turn", "pause"],
		["compaction", "pause"],
		["refusal", "refusal"],
		["something_new", "other"],
	])("reads stop reason %s as %s", async (reason, expected) => {
		const { fetch } = stub(json(message([], reason)));
		expect((await claude(fetch).chat(ask())).stopReason).toBe(expected);
	});

	it("sends a reply back to Claude exactly as Claude wrote it", async () => {
		const original = [THINKING, TEXT, SERVER_TOOL, TOOL_USE];
		const { fetch, sent } = stub(
			json(message(original, "tool_use")),
			json(message([])),
		);
		const c = claude(fetch);
		const first = await c.chat(ask());

		await c.chat({
			messages: [
				...ask().messages,
				first.message,
				{
					role: "user",
					content: [
						{ type: "tool_result", toolCallId: "toolu_1", content: "GE: 4.5%" },
					],
				},
			],
		});

		const messages = sent[1]?.body.messages;
		expect(Array.isArray(messages) && messages[1]).toEqual({
			role: "assistant",
			content: original,
		});
	});

	it("leaves out reasoning it cannot sign and another provider's blocks", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch).chat({
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: [
						{ type: "reasoning", text: "unsigned" },
						{
							type: "provider",
							origin: { provider: "openai-compatible", block: { type: "x" } },
						},
						{
							type: "text",
							text: "hello",
							origin: {
								provider: "openai-compatible",
								block: { content: "hello" },
							},
						},
					],
				},
				{
					role: "assistant",
					content: [
						{ type: "provider", origin: { provider: "other", block: {} } },
					],
				},
				{ role: "user", content: "again" },
			],
		});
		expect(sent[0]?.body.messages).toEqual([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: [{ type: "text", text: "hello" }] },
			{ role: "user", content: "again" },
		]);
	});
});

describe("Anthropic stream", () => {
	const finalContent = [
		{ ...THINKING },
		{ type: "text", text: "Hello", citations: null },
		{ ...TOOL_USE, input: { q: "x" } },
	];
	const events = [
		{
			type: "message_start",
			message: {
				...message([]),
				stop_reason: null,
				usage: { input_tokens: 10, output_tokens: 1 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "thinking", thinking: "", signature: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "thinking_delta", thinking: "Check the canton first." },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "signature_delta", signature: "sig-abc" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "content_block_start",
			index: 1,
			content_block: { type: "text", text: "", citations: null },
		},
		{
			type: "content_block_delta",
			index: 1,
			delta: { type: "text_delta", text: "Hel" },
		},
		{
			type: "content_block_delta",
			index: 1,
			delta: { type: "text_delta", text: "lo" },
		},
		{ type: "content_block_stop", index: 1 },
		{
			type: "content_block_start",
			index: 2,
			content_block: {
				type: "tool_use",
				id: "toolu_1",
				name: "lookup",
				input: {},
			},
		},
		{
			type: "content_block_delta",
			index: 2,
			delta: { type: "input_json_delta", partial_json: '{"q":' },
		},
		{
			type: "content_block_delta",
			index: 2,
			delta: { type: "input_json_delta", partial_json: '"x"}' },
		},
		{ type: "content_block_stop", index: 2 },
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 20 },
		},
		{ type: "message_stop" },
	];

	it("streams reasoning, text and complete tool calls, then the same response a one-shot request gives", async () => {
		const { fetch, sent } = stub(
			sse(events),
			json({
				...message(finalContent, "tool_use"),
				usage: { input_tokens: 10, output_tokens: 20 },
			}),
		);
		const c = claude(fetch);

		const seen: StreamEvent[] = [];
		for await (const event of c.stream(ask())) seen.push(event);
		const oneShot = await c.chat(ask());

		expect(seen.slice(0, -1)).toEqual([
			{ type: "reasoning", text: "Check the canton first." },
			{ type: "text", text: "Hel" },
			{ type: "text", text: "lo" },
			{
				type: "tool_call",
				call: {
					type: "tool_call",
					id: "toolu_1",
					name: "lookup",
					input: { q: "x" },
					origin: {
						provider: "anthropic",
						block: { ...TOOL_USE, input: { q: "x" } },
					},
				},
			},
		]);
		const done = seen.at(-1);
		expect(done?.type).toBe("done");
		const streamed = done?.type === "done" ? done.response : undefined;
		expect(streamed?.text).toBe(oneShot.text);
		expect(streamed?.toolCalls).toEqual(oneShot.toolCalls);
		expect(streamed?.stopReason).toBe(oneShot.stopReason);
		expect(streamed?.usage).toEqual(oneShot.usage);
		expect(streamed?.message.content).toEqual(oneShot.message.content);
		expect(sent[0]?.body).toMatchObject({ stream: true, max_tokens: 64_000 });
	});

	it("aborts the provider request when the consumer leaves", async () => {
		const { fetch, sent } = stub(sse(events.slice(0, 7), true));
		for await (const event of claude(fetch).stream(ask())) {
			if (event.type === "text") break;
		}
		expect(sent[0]?.signal?.aborted).toBe(true);
	});
});

describe("Anthropic errors and retries", () => {
	it("retries a rate limit after the delay the API asks for", async () => {
		const { fetch, sent } = stub(
			apiError(429, "rate_limit_error", { "retry-after-ms": "1" }),
			json(message([{ type: "text", text: "ok", citations: null }])),
		);
		expect((await claude(fetch).chat(ask())).text).toBe("ok");
		expect(sent).toHaveLength(2);
	});

	it("retries an overloaded API", async () => {
		const { fetch, sent } = stub(
			apiError(529, "overloaded_error", { "retry-after-ms": "1" }),
			json(message([])),
		);
		await claude(fetch).chat(ask());
		expect(sent).toHaveLength(2);
	});

	it("raises E_POLARIS_RATE_LIMITED once the retries are spent, with the request id", async () => {
		const limited = apiError(429, "rate_limit_error", {
			"retry-after-ms": "1",
		});
		const { fetch, sent } = stub(limited, limited, limited);
		const error = await rejection(claude(fetch).chat(ask()));
		expect(error).toBeInstanceOf(errors.E_POLARIS_RATE_LIMITED);
		expect(error).toHaveProperty("status", 503);
		expect(String(Reflect.get(Object(error), "message"))).toContain(
			"request req_test_1",
		);
		expect(sent).toHaveLength(3);
	});

	it.each([
		[401, "authentication_error", errors.E_POLARIS_AUTHENTICATION],
		[403, "permission_error", errors.E_POLARIS_AUTHENTICATION],
		[400, "invalid_request_error", errors.E_POLARIS_PROVIDER_REJECTED],
		[404, "not_found_error", errors.E_POLARIS_PROVIDER_REJECTED],
	])("maps a %s without retrying it", async (status, type, code) => {
		const { fetch, sent } = stub(apiError(status, type));
		await expect(claude(fetch).chat(ask())).rejects.toThrow(code);
		expect(sent).toHaveLength(1);
	});

	it("maps an unreachable API", async () => {
		const fetch: Transport = async () => {
			throw new TypeError("fetch failed");
		};
		await expect(claude(fetch, { maxRetries: 0 }).chat(ask())).rejects.toThrow(
			errors.E_POLARIS_PROVIDER_UNREACHABLE,
		);
	});

	it("reports polaris's own size bound, not a connection failure", async () => {
		const { fetch } = stub(
			json(
				message([{ type: "text", text: "x".repeat(2_000), citations: null }]),
			),
		);
		await expect(
			claude(fetch, { maxRetries: 0 }, { maxResponseBytes: 500 }).chat(ask()),
		).rejects.toThrow(errors.E_POLARIS_RESPONSE_TOO_LARGE);
	});

	it("keeps the configured key, and the one the SDK reads from the environment, out of the error", async () => {
		const echoing: Transport = async (_input, init) =>
			json(
				{
					type: "error",
					error: {
						type: "authentication_error",
						message: `invalid credentials: ${new Headers(init?.headers).get("authorization")}`,
					},
				},
				401,
			)();
		const configured = await rejection(
			claude(echoing, { maxRetries: 0 }).chat(ask()),
		);
		expect(configured).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
		expect(String(configured)).not.toContain(KEY);

		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-from-env-0003");
		try {
			const fromEnv = await rejection(
				claude(echoing, { maxRetries: 0, apiKey: undefined }).chat(ask()),
			);
			expect(fromEnv).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
			const everything =
				JSON.stringify(fromEnv) +
				String(fromEnv) +
				Reflect.get(Object(fromEnv), "stack");
			expect(everything).not.toContain("sk-ant-from-env-0003");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	/** An API that copies the credentials it received into its error. */
	function echoing(during?: () => void): Transport {
		return async (_input, init) => {
			during?.();
			const headers = new Headers(init?.headers);
			const received = `${headers.get("x-api-key")} ${headers.get("authorization")}`;
			return json(
				{
					type: "error",
					error: {
						type: "authentication_error",
						message: `invalid credentials: ${received}`,
					},
				},
				401,
			)();
		};
	}

	it("keeps the environment key the call was sent with out of the error, though it changes during the call", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-rotated-from-0005");
		try {
			const error = await rejection(
				claude(
					echoing(() => {
						vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-rotated-to-0006");
					}),
					{ maxRetries: 0, apiKey: undefined },
				).chat(ask()),
			);
			expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
			const shown = exposed(error);
			expect(shown).not.toContain("sk-ant-rotated-from-0005");
			expect(shown).toContain("invalid credentials: ");
			expect(shown).toContain("[redacted]");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("keeps an environment token given with surrounding spaces out of the error, as it is sent", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", " tok-ant-spaced-0007\t");
		try {
			const error = await rejection(
				claude(echoing(), { maxRetries: 0, apiKey: undefined }).chat(ask()),
			);
			expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
			const shown = exposed(error);
			expect(shown).not.toContain("tok-ant-spaced-0007");
			expect(shown).toContain("invalid credentials: null Bearer [redacted]");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("refuses a redirect: the prompt never goes to the other origin", async () => {
		const { fetch, sent } = stub(
			() =>
				new Response(null, {
					status: 307,
					headers: { location: "https://elsewhere.test/v1/messages" },
				}),
		);
		const error = await rejection(claude(fetch, { maxRetries: 0 }).chat(ask()));
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_REJECTED);
		expect(String(error)).toMatch(/which polaris does not follow/);
		expect(sent.map((request) => new URL(request.url).host)).toEqual([
			"api.anthropic.com",
		]);
	});
});

describe("Anthropic config and edge cases", () => {
	it.each([
		[{ maxTokens: 0 }, /`maxTokens` must be a positive integer/],
		[{ maxRetries: -1 }, /`maxRetries` must be an integer, 0 or more/],
	])("refuses %j", (config, message) => {
		const polaris = new Polaris({
			providers: { claude: providers.anthropic({ model: MODEL, ...config }) },
		});
		expect(() => polaris.use("claude")).toThrow(message);
	});

	it("uses the configured output limit, and names the fallback models", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch, {
			maxTokens: 2_048,
			fallbacks: [{ model: "claude-fallback-model" }],
		}).chat(ask());
		expect(sent[0]?.body).toMatchObject({
			max_tokens: 2_048,
			fallbacks: [{ model: "claude-fallback-model" }],
		});
	});

	it("sends an error tool result, a plain assistant turn, and ignores a malformed own block", async () => {
		const { fetch, sent } = stub(json(message([])));
		await claude(fetch).chat({
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "Let me look." },
				{
					role: "assistant",
					content: [
						{
							type: "text",
							text: "fallback text",
							origin: { provider: "anthropic", block: "not a block" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							toolCallId: "toolu_9",
							content: "timed out",
							isError: true,
						},
					],
				},
			],
		});
		expect(sent[0]?.body.messages).toEqual([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "Let me look." },
			{ role: "assistant", content: [{ type: "text", text: "fallback text" }] },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_9",
						content: "timed out",
						is_error: true,
					},
				],
			},
		]);
	});

	it("reads redacted reasoning as empty reasoning that keeps its block", async () => {
		const redacted = { type: "redacted_thinking", data: "opaque" };
		const { fetch } = stub(json(message([redacted])));
		const response = await claude(fetch).chat(ask());
		expect(response.message.content).toEqual([
			{
				type: "reasoning",
				text: "",
				origin: { provider: "anthropic", block: redacted },
			},
		]);
	});

	it("maps a server error once retries are off", async () => {
		const { fetch } = stub(apiError(500, "api_error"));
		await expect(claude(fetch, { maxRetries: 0 }).chat(ask())).rejects.toThrow(
			errors.E_POLARIS_PROVIDER_UNAVAILABLE,
		);
	});

	it("maps an error raised while streaming", async () => {
		const { fetch } = stub(apiError(400, "invalid_request_error"));
		const stream = claude(fetch).stream(ask());
		await expect(stream.next()).rejects.toThrow(
			errors.E_POLARIS_PROVIDER_REJECTED,
		);
	});

	it("rejects with the caller's reason when the caller cancels", async () => {
		const controller = new AbortController();
		const reason = new Error("left the page");
		const fetch: Transport = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
				controller.abort(reason);
			});
		const error = await rejection(
			claude(fetch).chat(ask(), { signal: controller.signal }),
		);
		expect(error).toBe(reason);
	});
});
