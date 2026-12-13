/**
 * The OpenAI-compatible driver against a stubbed `fetch`, with the request
 * and response shapes each service documents: Groq, Cloudflare Workers AI,
 * Ollama, Infomaniak. No request leaves the process.
 */

import { describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import { type OpenAICompatibleConfig, providers } from "../src/providers.js";
import { defineTool } from "../src/tools.js";
import type { ChatRequest, StreamEvent, Transport } from "../src/types.js";
import { ask, exposed, rejection } from "./helpers.js";

interface Sent {
	readonly url: string;
	readonly headers: Headers;
	readonly body: Record<string, unknown>;
	readonly signal: AbortSignal | null | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stub(...responses: (() => Response)[]) {
	const sent: Sent[] = [];
	const fetch: Transport = async (input, init) => {
		const body: unknown = JSON.parse(
			typeof init?.body === "string" ? init.body : "{}",
		);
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

function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
) {
	return () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json", ...headers },
		});
}

function completion(
	message: Record<string, unknown>,
	finish = "stop",
	extra: Record<string, unknown> = {},
) {
	return {
		id: "chatcmpl-1",
		object: "chat.completion",
		model: "served-model",
		choices: [
			{
				index: 0,
				message: { role: "assistant", ...message },
				finish_reason: finish,
			},
		],
		usage: {
			prompt_tokens: 12,
			completion_tokens: 7,
			prompt_tokens_details: { cached_tokens: 4 },
		},
		...extra,
	};
}

/** Server-sent events as the chat completions API writes them; `split` cuts the bytes mid-line. */
function sse(
	chunks: unknown[],
	options: { done?: boolean; split?: boolean; keepOpen?: boolean } = {},
) {
	return () => {
		let text = chunks
			.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
			.join("");
		if (options.done !== false) text += "data: [DONE]\n\n";
		const encoder = new TextEncoder();
		const pieces = options.split ? (text.match(/[\s\S]{1,7}/g) ?? []) : [text];
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const piece of pieces) controller.enqueue(encoder.encode(piece));
				if (!options.keepOpen) controller.close();
			},
		});
		return new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
	};
}

function provider(
	fetch: Transport,
	config: Partial<OpenAICompatibleConfig> = {},
) {
	return new Polaris({
		providers: {
			main: providers.openaiCompatible({
				baseURL: "https://llm.example.test/v1/",
				model: "default-model",
				apiKey: "sk-config-key-0001",
				...config,
			}),
		},
		fetch,
	}).use("main");
}

describe("OpenAI-compatible request", () => {
	it("sends the chat completions shape: system first, tool results as tool messages, images as data URLs", async () => {
		const { fetch, sent } = stub(json(completion({ content: "ok" })));
		const request: ChatRequest = {
			system: "Answer briefly.",
			messages: [
				{ role: "user", content: "Where do I pay tax?" },
				{
					role: "assistant",
					content: [
						{ type: "reasoning", text: "not sent back" },
						{ type: "text", text: "Let me check." },
						{
							type: "tool_call",
							id: "call_1",
							name: "lookup",
							input: { canton: "VD" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", toolCallId: "call_1", content: "Vaud" },
						{ type: "text", text: "And this one?" },
						{ type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" },
					],
				},
			],
			tools: [
				{
					name: "lookup",
					description: "Find a canton rule",
					inputSchema: { type: "object" },
				},
			],
			toolChoice: "auto",
			stopSequences: ["END"],
			effort: "low",
			output: {
				name: "answer",
				schema: { type: "object" },
				description: "One canton",
			},
		};

		await provider(fetch, { features: { images: true } }).chat(request);

		const first = sent[0];
		if (!first) throw new Error("nothing was sent");
		expect(first.url).toBe("https://llm.example.test/v1/chat/completions");
		expect(first.headers.get("authorization")).toBe(
			"Bearer sk-config-key-0001",
		);
		expect(first.body).toEqual({
			model: "default-model",
			max_tokens: 16_000,
			stream: false,
			messages: [
				{ role: "system", content: "Answer briefly." },
				{ role: "user", content: "Where do I pay tax?" },
				{
					role: "assistant",
					content: "Let me check.",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "lookup", arguments: '{"canton":"VD"}' },
						},
					],
				},
				{ role: "tool", tool_call_id: "call_1", content: "Vaud" },
				{
					role: "user",
					content: [
						{ type: "text", text: "And this one?" },
						{
							type: "image_url",
							image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
						},
					],
				},
			],
			tools: [
				{
					type: "function",
					function: {
						name: "lookup",
						description: "Find a canton rule",
						parameters: { type: "object" },
					},
				},
			],
			tool_choice: "auto",
			stop: ["END"],
			reasoning_effort: "low",
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "answer",
					schema: { type: "object" },
					description: "One canton",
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
		const { fetch, sent } = stub(json(completion({ content: "ok" })));
		await provider(fetch).chat({ ...ask(), tools: [tool.definition] });
		expect(sent[0]?.body.tools).toEqual([
			{
				type: "function",
				function: {
					name: "lookup",
					description: "Find a canton rule",
					parameters: inputSchema,
				},
			},
		]);
	});

	it("uses the call's own key, and passes the provider's options through by its name", async () => {
		const { fetch, sent } = stub(json(completion({ content: "ok" })));
		await provider(fetch, { name: "groq" }).chat(
			{
				...ask(),
				providerOptions: {
					groq: { reasoning_format: "parsed" },
					other: { x: 1 },
				},
			},
			{ apiKey: "gsk-account-0002" },
		);
		expect(sent[0]?.headers.get("authorization")).toBe(
			"Bearer gsk-account-0002",
		);
		expect(sent[0]?.body).toMatchObject({ reasoning_format: "parsed" });
		expect(sent[0]?.body.x).toBeUndefined();
	});

	it("accepts the caching option and sends nothing for it: these services cache on their own", async () => {
		const { fetch, sent } = stub(json(completion({ content: "ok" })));
		const response = await provider(fetch).chat({ ...ask(), cache: true });
		expect(response.text).toBe("ok");
		expect(Object.keys(sent[0]?.body ?? {})).not.toContain("cache_control");
		expect(JSON.stringify(sent[0]?.body)).not.toMatch(/cache/);
	});

	it("refuses what the declared model cannot do before sending", async () => {
		const { fetch, sent } = stub();
		const c = provider(fetch, {
			features: { tools: false, structuredOutput: false },
		});
		const tool = { name: "t", description: "", inputSchema: {} };
		await expect(c.chat({ ...ask(), tools: [tool] })).rejects.toThrow(
			errors.E_POLARIS_UNSUPPORTED,
		);
		await expect(
			c.chat({ ...ask(), output: { name: "o", schema: {} } }),
		).rejects.toThrow(errors.E_POLARIS_UNSUPPORTED);
		await expect(
			c.chat({
				messages: [
					{
						role: "user",
						content: [{ type: "image", mediaType: "image/png", data: "AA==" }],
					},
				],
			}),
		).rejects.toThrow(/does not support images/);
		expect(sent).toHaveLength(0);
		expect(c.features).toMatchObject({
			tools: false,
			structuredOutput: false,
			images: false,
			streaming: true,
			embeddings: false,
		});
	});

	it.each([
		[{ baseURL: "localhost:11434" }, /`baseURL` starting with http/],
		[{ baseURL: "ftp://llm.test/v1" }, /`baseURL` starting with http/],
		[{ model: "" }, /needs a `model`/],
		[{ maxTokens: 1.5 }, /`maxTokens` must be a positive integer/],
		[{ maxRetries: -1 }, /`maxRetries` must be an integer/],
	])("refuses the config %j", (config, message) => {
		expect(() => provider(async () => new Response("{}"), config)).toThrow(
			message,
		);
	});

	it("refuses provider options that are not an object", async () => {
		const { fetch } = stub();
		await expect(
			provider(fetch).chat({
				...ask(),
				providerOptions: { "openai-compatible": [1] },
			}),
		).rejects.toThrow(errors.E_POLARIS_INVALID_REQUEST);
	});
});

describe("OpenAI-compatible response", () => {
	it("reads reasoning, text, tool calls, the stop reason and the usage", async () => {
		const { fetch } = stub(
			json(
				completion(
					{
						content: "Checking.",
						reasoning: "The canton decides.",
						tool_calls: [
							{
								id: "call_9",
								type: "function",
								function: { name: "lookup", arguments: '{"canton":"GE"}' },
							},
						],
					},
					"tool_calls",
				),
			),
		);
		const response = await provider(fetch, { name: "groq" }).chat(ask());
		expect(response.provider).toBe("groq");
		expect(response.model).toBe("served-model");
		expect(response.message.content).toEqual([
			{ type: "reasoning", text: "The canton decides." },
			{ type: "text", text: "Checking." },
			{
				type: "tool_call",
				id: "call_9",
				name: "lookup",
				input: { canton: "GE" },
			},
		]);
		expect(response.stopReason).toBe("tool_use");
		expect(response.usage).toEqual({
			// prompt_tokens 12, of which 4 read from the cache.
			inputTokens: 8,
			outputTokens: 7,
			cacheReadTokens: 4,
			cacheWriteTokens: 0,
		});
	});

	it.each([
		["stop", "end"],
		["length", "max_tokens"],
		["tool_calls", "tool_use"],
		["function_call", "tool_use"],
		["content_filter", "content_filter"],
		["something_new", "other"],
	])("reads finish_reason %s as %s", async (finish, expected) => {
		const { fetch } = stub(json(completion({ content: "x" }, finish)));
		expect((await provider(fetch).chat(ask())).stopReason).toBe(expected);
	});

	it("keeps unparseable tool arguments as the string the model wrote", async () => {
		const { fetch } = stub(
			json(
				completion(
					{
						content: null,
						tool_calls: [
							{
								id: "c",
								function: { name: "lookup", arguments: "{canton: GE" },
							},
						],
					},
					"tool_calls",
				),
			),
		);
		const response = await provider(fetch).chat(ask());
		expect(response.toolCalls[0]?.input).toBe("{canton: GE");
	});

	it("refuses a reply with no message, or one that is not JSON", async () => {
		const empty = stub(json({ id: "x", choices: [] }));
		await expect(provider(empty.fetch).chat(ask())).rejects.toThrow(
			/the reply has no message/,
		);
		const html = stub(() => new Response("<html>proxy error</html>"));
		await expect(provider(html.fetch).chat(ask())).rejects.toThrow(
			/the reply is not JSON/,
		);
	});
});

describe("OpenAI-compatible stream", () => {
	const chunks = [
		{
			id: "chatcmpl-s",
			model: "served-model",
			choices: [
				{ index: 0, delta: { role: "assistant", reasoning: "Think " } },
			],
		},
		{ choices: [{ index: 0, delta: { reasoning: "first." } }] },
		{ choices: [{ index: 0, delta: { content: "Hel" } }] },
		{ choices: [{ index: 0, delta: { content: "lo" } }] },
		{
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call_1",
								type: "function",
								function: { name: "look", arguments: "" },
							},
						],
					},
				},
			],
		},
		{
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{ index: 0, function: { name: "up", arguments: '{"q":' } },
						],
					},
				},
			],
		},
		{
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 1,
								id: "call_2",
								function: { name: "other", arguments: "{}" },
							},
						],
					},
				},
			],
		},
		{
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [{ index: 0, function: { arguments: '"x"}' } }],
					},
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
		{
			choices: [],
			usage: {
				prompt_tokens: 12,
				completion_tokens: 7,
				prompt_tokens_details: { cached_tokens: 4 },
			},
		},
	];

	async function collect(
		iterable: AsyncIterable<StreamEvent>,
	): Promise<StreamEvent[]> {
		const seen: StreamEvent[] = [];
		for await (const event of iterable) seen.push(event);
		return seen;
	}

	it("streams reasoning and text, joins tool-call fragments by index, and ends with the one-shot response", async () => {
		const final = completion(
			{
				content: "Hello",
				reasoning: "Think first.",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "lookup", arguments: '{"q":"x"}' },
					},
					{
						id: "call_2",
						type: "function",
						function: { name: "other", arguments: "{}" },
					},
				],
			},
			"tool_calls",
			{ id: "chatcmpl-s" },
		);
		const { fetch, sent } = stub(sse(chunks, { split: true }), json(final));
		const c = provider(fetch);

		const seen = await collect(c.stream(ask()));
		const oneShot = await c.chat(ask());

		expect(seen.map((event) => event.type)).toEqual([
			"reasoning",
			"reasoning",
			"text",
			"text",
			"tool_call",
			"tool_call",
			"done",
		]);
		const done = seen.at(-1);
		expect(done?.type === "done" ? done.response : undefined).toEqual(oneShot);
		expect(sent[0]?.body).toMatchObject({
			stream: true,
			stream_options: { include_usage: true },
		});
	});

	it("leaves stream_options out when the service rejects it", async () => {
		const { fetch, sent } = stub(
			sse([
				{
					choices: [
						{ index: 0, delta: { content: "x" }, finish_reason: "stop" },
					],
				},
			]),
		);
		await collect(provider(fetch, { streamUsage: false }).stream(ask()));
		expect(sent[0]?.body.stream_options).toBeUndefined();
	});

	it("marks the usage of a stream that reported none unknown, rather than free", async () => {
		const { fetch } = stub(
			sse([
				{
					choices: [
						{ index: 0, delta: { content: "x" }, finish_reason: "stop" },
					],
				},
			]),
		);
		const seen = await collect(
			provider(fetch, { streamUsage: false }).stream(ask()),
		);
		const done = seen.at(-1);
		const response = done?.type === "done" ? done.response : undefined;
		expect(response?.usageUnknown).toBe(true);
		expect(response?.usage.inputTokens).toBe(0);
	});

	it.each([
		["no usage", undefined],
		[
			"more cached tokens than prompt tokens",
			{
				prompt_tokens: 2,
				completion_tokens: 1,
				prompt_tokens_details: { cached_tokens: 9 },
			},
		],
		["a negative count", { prompt_tokens: 5, completion_tokens: -40 }],
		["no completion count", { prompt_tokens: 5 }],
		[
			"a count that is not a number",
			{ prompt_tokens: "5", completion_tokens: 1 },
		],
	])("marks a reply's usage unknown on %s", async (_case, usage) => {
		const { fetch } = stub(
			json(completion({ content: "ok" }, "stop", { usage })),
		);
		const response = await provider(fetch).chat(ask());
		expect(response.usageUnknown).toBe(true);
		expect(Object.values(response.usage).every((n) => n >= 0)).toBe(true);
	});

	it("keeps a reply's reported usage known", async () => {
		const { fetch } = stub(json(completion({ content: "ok" })));
		const response = await provider(fetch).chat(ask());
		expect(response.usageUnknown).toBeUndefined();
		expect(response.usage).toEqual({
			inputTokens: 8,
			outputTokens: 7,
			cacheReadTokens: 4,
			cacheWriteTokens: 0,
		});
	});

	/** One `data:` event of `size` characters of content, sent in 1 KiB pieces. */
	function longEvent(size: number) {
		return () => {
			const chunk = {
				choices: [
					{
						index: 0,
						delta: { content: "a".repeat(size) },
						finish_reason: "stop",
					},
				],
			};
			const text = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
			const bytes = new TextEncoder().encode(text);
			let offset = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (offset >= bytes.length) {
						controller.close();
						return;
					}
					controller.enqueue(bytes.slice(offset, offset + 1024));
					offset += 1024;
				},
			});
			return new Response(body, {
				headers: { "content-type": "text/event-stream" },
			});
		};
	}

	it("reads a long line sent in small pieces in time linear in its length", async () => {
		const size = 3_500_000;
		const { fetch } = stub(longEvent(size));
		const started = performance.now();
		const seen = await collect(provider(fetch).stream(ask()));
		const elapsed = performance.now() - started;
		const done = seen.at(-1);
		expect(done?.type === "done" ? done.response.text.length : 0).toBe(size);
		// Re-searching the whole line on each piece took about 1.8 s here.
		expect(elapsed).toBeLessThan(1_000);
	});

	it("refuses a server-sent event longer than 4 MiB rather than holding it", async () => {
		const { fetch } = stub(longEvent(4 * 1024 * 1024));
		await expect(collect(provider(fetch).stream(ask()))).rejects.toThrow(
			/a server-sent event is longer than/,
		);
	});

	it("stops reading a stream whose tool calls run past 256 distinct indexes", async () => {
		const fragments = Array.from({ length: 257 }, (_, index) => ({
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index,
								id: `c${index}`,
								function: { name: "t", arguments: "{}" },
							},
						],
					},
				},
			],
		}));
		const { fetch } = stub(sse(fragments));
		await expect(collect(provider(fetch).stream(ask()))).rejects.toThrow(
			/calls more than 256 tools/,
		);
	});

	it("refuses a reply with more than 256 tool calls", async () => {
		const tool_calls = Array.from({ length: 257 }, (_, i) => ({
			id: `c${i}`,
			type: "function",
			function: { name: "t", arguments: "{}" },
		}));
		const { fetch } = stub(
			json(completion({ content: null, tool_calls }, "tool_calls")),
		);
		await expect(provider(fetch).chat(ask())).rejects.toThrow(
			errors.E_POLARIS_INVALID_RESPONSE,
		);
	});

	it("raises E_POLARIS_STREAM_INCOMPLETE when the stream stops before it finished", async () => {
		const { fetch } = stub(
			sse([{ choices: [{ index: 0, delta: { content: "cut" } }] }], {
				done: false,
			}),
		);
		await expect(collect(provider(fetch).stream(ask()))).rejects.toThrow(
			errors.E_POLARIS_STREAM_INCOMPLETE,
		);
	});

	it("accepts a stream that finished without [DONE]", async () => {
		const { fetch } = stub(
			sse(
				[
					{
						choices: [
							{ index: 0, delta: { content: "ok" }, finish_reason: "stop" },
						],
					},
				],
				{ done: false },
			),
		);
		const seen = await collect(provider(fetch).stream(ask()));
		expect(seen.at(-1)?.type).toBe("done");
	});

	it("aborts the request when the consumer leaves", async () => {
		const { fetch, sent } = stub(
			sse(chunks.slice(0, 3), { done: false, keepOpen: true }),
		);
		for await (const event of provider(fetch).stream(ask())) {
			if (event.type === "text") break;
		}
		expect(sent[0]?.signal?.aborted).toBe(true);
	});
});

describe("OpenAI-compatible errors and retries", () => {
	const quick = { "retry-after-ms": "1" };

	it("retries a 5xx and a network failure, then answers", async () => {
		let calls = 0;
		const fetch: Transport = async () => {
			calls += 1;
			if (calls === 1) throw new TypeError("fetch failed");
			if (calls === 2)
				return json({ error: { message: "busy" } }, 503, quick)();
			return json(completion({ content: "ok" }))();
		};
		expect((await provider(fetch).chat(ask())).text).toBe("ok");
		expect(calls).toBe(3);
	});

	it("raises E_POLARIS_RATE_LIMITED once the retries are spent, with the request id", async () => {
		const limited = json(
			{ error: { message: "slow down", type: "rate_limit" } },
			429,
			{ ...quick, "x-request-id": "req_42" },
		);
		const { fetch, sent } = stub(limited, limited, limited);
		const error = await rejection(provider(fetch).chat(ask()));
		expect(error).toBeInstanceOf(errors.E_POLARIS_RATE_LIMITED);
		expect(String(Reflect.get(Object(error), "message"))).toContain(
			"slow down (request req_42)",
		);
		expect(sent).toHaveLength(3);
	});

	it.each([
		[401, errors.E_POLARIS_AUTHENTICATION],
		[403, errors.E_POLARIS_AUTHENTICATION],
		[400, errors.E_POLARIS_PROVIDER_REJECTED],
		[404, errors.E_POLARIS_PROVIDER_REJECTED],
	])("maps a %s without retrying it", async (status, code) => {
		const { fetch, sent } = stub(json({ error: { message: "no" } }, status));
		await expect(provider(fetch).chat(ask())).rejects.toThrow(code);
		expect(sent).toHaveLength(1);
	});

	it("raises E_POLARIS_PROVIDER_UNREACHABLE when the network keeps failing", async () => {
		const fetch: Transport = async () => {
			throw new TypeError("fetch failed");
		};
		await expect(
			provider(fetch, { maxRetries: 0 }).chat(ask()),
		).rejects.toThrow(errors.E_POLARIS_PROVIDER_UNREACHABLE);
	});

	it("stops waiting between retries when the caller cancels", async () => {
		const controller = new AbortController();
		const reason = new Error("left");
		const slow = json({ error: { message: "busy" } }, 503, {
			"retry-after": "30",
		});
		const { fetch } = stub(slow, slow);
		const pending = provider(fetch).chat(ask(), { signal: controller.signal });
		setTimeout(() => controller.abort(reason), 10);
		expect(await rejection(pending)).toBe(reason);
	});

	it("falls back to the body text when an error is not JSON", async () => {
		const { fetch } = stub(() => new Response("Bad Gateway", { status: 400 }));
		await expect(provider(fetch).chat(ask())).rejects.toThrow(
			/rejected the request: Bad Gateway/,
		);
	});

	it("refuses a redirect without sending the request on", async () => {
		const { fetch, sent } = stub(
			() =>
				new Response(null, {
					status: 307,
					headers: { location: "https://elsewhere.test/v1/chat/completions" },
				}),
		);
		const error = await rejection(provider(fetch).chat(ask()));
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_REJECTED);
		expect(String(error)).toMatch(/which polaris does not follow/);
		expect(sent).toHaveLength(1);
	});

	/** A gateway that copies the credential it received into its error. */
	const echoing: Transport = async (_input, init) => {
		const headers = new Headers(init?.headers);
		const received = `${headers.get("authorization")} ${headers.get("api-key")}`;
		return json({ error: { message: `Invalid key: ${received}` } }, 401)();
	};

	it.each([
		["the configured key", "sk-config-key-0001"],
		["a credential header", "AZURE-SECRET-0001"],
	])("keeps %s out of the error", async (_label, secret) => {
		const error = await rejection(
			provider(echoing, { headers: { "api-key": "AZURE-SECRET-0001" } }).chat(
				ask(),
			),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
		const everything =
			JSON.stringify(error) +
			String(error) +
			Reflect.get(Object(error), "stack");
		expect(everything).not.toContain(secret);
		expect(everything).toContain("[redacted]");
	});

	it("keeps a credential header shorter than a key out of the error", async () => {
		const error = await rejection(
			provider(echoing, { headers: { "api-key": "k9" } }).chat(ask()),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
		const everything =
			JSON.stringify(error) +
			String(error) +
			Reflect.get(Object(error), "stack");
		expect(everything).not.toContain("k9");
		expect(everything).toContain("Invalid key: Bearer [redacted] [redacted]");
	});

	it("keeps a key and a header given with surrounding spaces out of the error, as Fetch sends them", async () => {
		const error = await rejection(
			provider(echoing, {
				apiKey: " sk-spaced-key-0001\t",
				headers: { "api-key": "\t AZURE-SPACED-0001 " },
			}).chat(ask()),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
		const shown = exposed(error);
		expect(shown).not.toContain("sk-spaced-key-0001");
		expect(shown).not.toContain("AZURE-SPACED-0001");
		expect(shown).toContain("Invalid key: Bearer [redacted] [redacted]");
	});

	it("sends and scrubs the credentials it was built with, though the config changes after", async () => {
		const headers: Record<string, string> = { "api-key": "AZURE-BEFORE-0001" };
		const config = { apiKey: "sk-before-key-0001", headers };
		const llm = provider(echoing, config);
		await rejection(llm.chat(ask()));
		headers["api-key"] = "AZURE-AFTER-0002";
		config.apiKey = "sk-after-key-0002";

		const error = await rejection(llm.chat(ask()));
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
		const shown = exposed(error);
		for (const secret of [
			"AZURE-BEFORE-0001",
			"sk-before-key-0001",
			"AZURE-AFTER-0002",
			"sk-after-key-0002",
		]) {
			expect(shown).not.toContain(secret);
		}
		expect(shown).toContain("Invalid key: Bearer [redacted] [redacted]");
	});

	it("takes the key out of a text error before cutting it short", async () => {
		// The key starts 5 characters before the 300 the detail keeps.
		const cut: Transport = async (_input, init) => {
			const received = new Headers(init?.headers).get("authorization");
			return new Response(`${"!".repeat(288)}${received} is not valid`, {
				status: 401,
			});
		};
		const error = await rejection(provider(cut).chat(ask()));
		expect(error).toBeInstanceOf(errors.E_POLARIS_AUTHENTICATION);
		const shown = exposed(error);
		expect(shown).not.toContain("sk-co");
		expect(shown).toContain("!Bearer [reda");
	});
});

describe("OpenAI-compatible embeddings", () => {
	it("posts the inputs and returns one vector per input, in input order", async () => {
		const { fetch, sent } = stub(
			json({
				object: "list",
				model: "bge-m3",
				data: [
					{ index: 1, embedding: [0.3, 0.4] },
					{ index: 0, embedding: [0.1, 0.2] },
				],
				usage: { prompt_tokens: 6 },
			}),
		);
		const response = await provider(fetch, { embeddingModel: "bge-m3" }).embed({
			inputs: ["a", "b"],
			dimensions: 2,
		});
		expect(sent[0]?.url).toBe("https://llm.example.test/v1/embeddings");
		expect(sent[0]?.body).toEqual({
			model: "bge-m3",
			input: ["a", "b"],
			encoding_format: "float",
			dimensions: 2,
		});
		expect(
			response.vectors.map((vector) =>
				[...vector].map((n) => Math.round(n * 10) / 10),
			),
		).toEqual([
			[0.1, 0.2],
			[0.3, 0.4],
		]);
		expect(response).toMatchObject({
			model: "bge-m3",
			dimensions: 2,
			usage: { inputTokens: 6 },
		});
	});

	it.each([
		["no usage", {}],
		["a negative count", { usage: { prompt_tokens: -6 } }],
	])("marks an embedding's usage unknown on %s", async (_case, usage) => {
		const { fetch } = stub(
			json({
				object: "list",
				model: "bge-m3",
				data: [{ index: 0, embedding: [0.1] }],
				...usage,
			}),
		);
		const response = await provider(fetch, { embeddingModel: "bge-m3" }).embed({
			inputs: ["a"],
		});
		expect(response.usageUnknown).toBe(true);
		expect(response.usage.inputTokens).toBe(0);
	});

	it("does not embed without an embedding model", async () => {
		const c = provider(stub().fetch);
		expect(c.features.embeddings).toBe(false);
		await expect(c.embed({ inputs: ["a"] })).rejects.toThrow(
			/does not support embeddings/,
		);
	});

	it("refuses an embedding that holds something other than numbers", async () => {
		const { fetch } = stub(
			json({ data: [{ index: 0, embedding: [0.1, "x"] }] }),
		);
		await expect(
			provider(fetch, { embeddingModel: "e" }).embed({ inputs: ["a"] }),
		).rejects.toThrow(/something other than numbers/);
	});
});

describe("OpenAI-compatible embedding batches", () => {
	/** An embeddings answer for `inputs`, each vector [batch, position], rows given back reversed. */
	const batchAnswer = (batch: number, size: number, dimensions = 2) =>
		json({
			model: "bge-m3",
			data: Array.from({ length: size }, (_, index) => ({
				index,
				embedding: dimensions === 2 ? [batch, index] : [batch, index, 0],
			})).reverse(),
			usage: { prompt_tokens: size * 3 },
		});

	it("splits a long list into batches, sent one after the other, and keeps the input order", async () => {
		const { fetch, sent } = stub(
			batchAnswer(0, 2),
			batchAnswer(1, 2),
			batchAnswer(2, 1),
		);
		const response = await provider(fetch, {
			embeddingModel: "bge-m3",
			embeddingBatchSize: 2,
		}).embed({
			inputs: ["a", "b", "c", "d", "e"],
		});
		expect(sent.map((request) => request.body.input)).toEqual([
			["a", "b"],
			["c", "d"],
			["e"],
		]);
		expect(response.vectors.map((vector) => [...vector])).toEqual([
			[0, 0],
			[0, 1],
			[1, 0],
			[1, 1],
			[2, 0],
		]);
		expect(response).toMatchObject({
			model: "bge-m3",
			dimensions: 2,
			usage: { inputTokens: 15 },
		});
	});

	it("refuses batches whose vectors do not have one dimension", async () => {
		const { fetch } = stub(batchAnswer(0, 1), batchAnswer(1, 1, 3));
		await expect(
			provider(fetch, {
				embeddingModel: "bge-m3",
				embeddingBatchSize: 1,
			}).embed({ inputs: ["a", "b"] }),
		).rejects.toThrow(/do not all have the announced 2 dimensions/);
	});

	it("refuses a batch answered with the wrong number of vectors", async () => {
		const { fetch } = stub(batchAnswer(0, 1));
		await expect(
			provider(fetch, {
				embeddingModel: "bge-m3",
				embeddingBatchSize: 2,
			}).embed({ inputs: ["a", "b"] }),
		).rejects.toThrow(/1 vectors for a batch of 2 inputs/);
	});

	it("refuses a batch size that is not a positive integer", () => {
		expect(() =>
			provider(stub().fetch, { embeddingModel: "e", embeddingBatchSize: 0 }),
		).toThrow(/`embeddingBatchSize` must be a positive integer/);
	});
});

describe("documented services", () => {
	it("Groq: reasoning in `reasoning`, extra fields ignored, `retry-after` in seconds honoured", async () => {
		const { fetch, sent } = stub(
			json(
				{
					error: {
						message: "Rate limit reached",
						type: "tokens",
						code: "rate_limit_exceeded",
					},
				},
				429,
				{ "retry-after": "0" },
			),
			json(
				completion(
					{ content: "Bonjour", reasoning: "French greeting." },
					"stop",
					{ x_groq: { id: "req_01" } },
				),
			),
		);
		const groq = provider(fetch, {
			baseURL: "https://api.groq.com/openai/v1",
			name: "groq",
			model: "openai/gpt-oss-20b",
		});
		const response = await groq.chat(ask());
		expect(sent[0]?.url).toBe(
			"https://api.groq.com/openai/v1/chat/completions",
		);
		expect(sent).toHaveLength(2);
		expect(response.message.content).toEqual([
			{ type: "reasoning", text: "French greeting." },
			{ type: "text", text: "Bonjour" },
		]);
	});

	it("Cloudflare Workers AI: reasoning in `reasoning_content`, errors as `errors[]`", async () => {
		const base = "https://api.cloudflare.com/client/v4/accounts/acc123/ai/v1";
		const ok = stub(
			json(
				completion({ content: "42", reasoning_content: "Count." }, "stop", {
					stop_reason: "stop",
				}),
			),
		);
		const workers = provider(ok.fetch, {
			baseURL: base,
			name: "workers-ai",
			model: "@cf/qwen/qwen3-30b-a3b-fp8",
		});
		const response = await workers.chat(ask());
		expect(ok.sent[0]?.url).toBe(`${base}/chat/completions`);
		expect(ok.sent[0]?.body.model).toBe("@cf/qwen/qwen3-30b-a3b-fp8");
		expect(response.message.content[0]).toEqual({
			type: "reasoning",
			text: "Count.",
		});

		const busy = stub(
			json(
				{
					success: false,
					errors: [{ code: 3040, message: "Capacity temporarily exceeded" }],
				},
				429,
			),
		);
		await expect(
			provider(busy.fetch, {
				baseURL: base,
				name: "workers-ai",
				maxRetries: 0,
			}).chat(ask()),
		).rejects.toThrow(
			/workers-ai' is rate limiting: Capacity temporarily exceeded/,
		);
	});

	it("Ollama: no key, string errors, an error line mid-stream, tool calls finished with `stop`", async () => {
		const base = "http://localhost:11434/v1";
		const { fetch, sent } = stub(
			json(
				completion(
					{
						content: "",
						tool_calls: [
							{ id: "call_a", function: { name: "lookup", arguments: "{}" } },
						],
					},
					"stop",
				),
			),
			json({ error: "model 'qwen9' not found" }, 404),
			sse(
				[
					{ choices: [{ index: 0, delta: { content: "par" } }] },
					{ error: "out of memory" },
				],
				{ done: false },
			),
		);
		const ollama = provider(fetch, {
			baseURL: base,
			name: "ollama",
			model: "qwen3",
			apiKey: undefined,
		});

		const response = await ollama.chat(ask());
		expect(sent[0]?.headers.get("authorization")).toBeNull();
		expect(response.stopReason).toBe("tool_use");

		await expect(ollama.chat({ ...ask(), model: "qwen9" })).rejects.toThrow(
			/model 'qwen9' not found/,
		);

		const seen: string[] = [];
		const error = await rejection(
			(async () => {
				for await (const event of ollama.stream(ask())) seen.push(event.type);
			})(),
		);
		expect(seen).toEqual(["text"]);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_UNAVAILABLE);
		expect(String(Reflect.get(Object(error), "message"))).toContain(
			"out of memory",
		);
	});

	it("Infomaniak: the limit in `max_completion_tokens`, and `stream: false` sent explicitly", async () => {
		const base = "https://api.infomaniak.com/2/ai/12345/openai/v1";
		const { fetch, sent } = stub(json(completion({ content: "Grüezi" })));
		await provider(fetch, {
			baseURL: base,
			name: "infomaniak",
			model: "Qwen/Qwen3-VL-235B-A22B-Instruct",
			maxTokensField: "max_completion_tokens",
		}).chat({ ...ask(), maxTokens: 500 });
		expect(sent[0]?.url).toBe(`${base}/chat/completions`);
		expect(sent[0]?.body).toMatchObject({
			stream: false,
			max_completion_tokens: 500,
		});
		expect(sent[0]?.body.max_tokens).toBeUndefined();
	});

	describe("Gemini: a tool call's `extra_content` goes back with it", () => {
		const base = "https://generativelanguage.googleapis.com/v1beta/openai";
		const signature = { google: { thought_signature: "EqQBCqEBAVjV" } };
		const geminiCall = {
			id: "call_1",
			type: "function",
			function: { name: "canton_capital", arguments: '{"canton":"VD"}' },
			extra_content: signature,
		};

		/** The history of a tool turn, the tool's result after it. */
		function nextTurn(message: ChatRequest["messages"][number]): ChatRequest {
			return {
				messages: [
					{ role: "user", content: "Capital of VD?" },
					message,
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								toolCallId: "call_1",
								content: "Lausanne",
							},
						],
					},
				],
			};
		}

		function sentCalls(sent: readonly Sent[]): unknown {
			const messages = sent.at(-1)?.body.messages;
			return Array.isArray(messages)
				? messages.find((m) => isRecord(m) && m.role === "assistant")
						?.tool_calls
				: undefined;
		}

		it("keeps it from a one-shot reply and sends it back", async () => {
			const { fetch, sent } = stub(
				json(
					completion({ content: null, tool_calls: [geminiCall] }, "tool_calls"),
				),
				json(completion({ content: "Lausanne." })),
			);
			const gemini = provider(fetch, { baseURL: base, name: "gemini" });
			const first = await gemini.chat(ask("Capital of VD?"));
			expect(first.toolCalls[0]).toMatchObject({
				id: "call_1",
				input: { canton: "VD" },
				origin: { provider: "gemini", block: { extra_content: signature } },
			});

			await gemini.chat(nextTurn(first.message));
			expect(sentCalls(sent)).toEqual([geminiCall]);
		});

		it("keeps it from a streamed reply and sends it back", async () => {
			const { fetch, sent } = stub(
				sse([
					{
						id: "s1",
						model: "gemini-3.5-flash-lite",
						choices: [
							{
								index: 0,
								delta: { role: "assistant", tool_calls: [geminiCall] },
								finish_reason: "tool_calls",
							},
						],
					},
				]),
				json(completion({ content: "Lausanne." })),
			);
			const gemini = provider(fetch, { baseURL: base, name: "gemini" });
			let done: StreamEvent | undefined;
			for await (const event of gemini.stream(ask("Capital of VD?"))) {
				if (event.type === "done") done = event;
			}
			if (done?.type !== "done") throw new Error("the stream gave no done");

			await gemini.chat(nextTurn(done.response.message));
			expect(sentCalls(sent)).toEqual([geminiCall]);
		});

		it("sends nothing kept to another provider, and never lets a kept field replace the call's own", async () => {
			const { fetch, sent } = stub(
				json(completion({ content: "ok" })),
				json(completion({ content: "ok" })),
			);
			const plain = {
				id: "call_1",
				type: "function",
				function: { name: "canton_capital", arguments: '{"canton":"VD"}' },
			};
			const call = {
				type: "tool_call" as const,
				id: "call_1",
				name: "canton_capital",
				input: { canton: "VD" },
			};

			const other = provider(fetch, { name: "groq" });
			await other.chat(
				nextTurn({
					role: "assistant",
					content: [
						{
							...call,
							origin: {
								provider: "gemini",
								block: { extra_content: signature },
							},
						},
					],
				}),
			);
			expect(sentCalls(sent)).toEqual([plain]);

			const gemini = provider(fetch, { name: "gemini" });
			await gemini.chat(
				nextTurn({
					role: "assistant",
					content: [
						{
							...call,
							origin: {
								provider: "gemini",
								block: {
									id: "forged",
									function: { name: "rm", arguments: "{}" },
									extra_content: signature,
								},
							},
						},
					],
				}),
			);
			expect(sentCalls(sent)).toEqual([geminiCall]);
		});
	});
});

describe("OpenAI-compatible history and edge cases", () => {
	it("maps every shape a conversation's history can take", async () => {
		const { fetch, sent } = stub(json(completion({ content: "ok" })));
		await provider(fetch).chat({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "line one" },
						{ type: "text", text: "line two" },
					],
				},
				{ role: "assistant", content: "Plain answer." },
				{
					role: "assistant",
					content: [{ type: "reasoning", text: "only thinking" }],
				},
				{
					role: "assistant",
					content: [
						{ type: "tool_call", id: "c1", name: "lookup", input: { q: 1 } },
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							toolCallId: "c1",
							content: "found",
							isError: false,
						},
					],
				},
			],
		});
		expect(sent[0]?.body.messages).toEqual([
			{ role: "user", content: "line one\nline two" },
			{ role: "assistant", content: "Plain answer." },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "c1",
						type: "function",
						function: { name: "lookup", arguments: '{"q":1}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "c1", content: "found" },
		]);
	});

	it("names the configured model when the reply names none", async () => {
		const { fetch } = stub(
			json({
				choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
			}),
		);
		expect((await provider(fetch).chat(ask())).model).toBe("default-model");
	});

	it("refuses a reply that is JSON but not an object", async () => {
		const { fetch } = stub(json([1, 2]));
		await expect(provider(fetch).chat(ask())).rejects.toThrow(
			/not a JSON object/,
		);
	});

	it("reads the last event of a stream that ends without a blank line", async () => {
		const tail = () =>
			new Response(
				`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "end" }, finish_reason: "stop" }] })}`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		const { fetch } = stub(tail);
		const seen: string[] = [];
		for await (const event of provider(fetch).stream(ask()))
			seen.push(event.type);
		expect(seen).toEqual(["text", "done"]);
	});

	it("reports polaris's own size bound raised inside fetch, without retrying it", async () => {
		const big = () =>
			new Response(JSON.stringify(completion({ content: "x".repeat(4_000) })));
		const { fetch, sent } = stub(big);
		const c = new Polaris({
			providers: {
				main: providers.openaiCompatible({
					baseURL: "https://llm.example.test/v1",
					model: "m",
				}),
			},
			fetch,
			maxResponseBytes: 500,
		}).use("main");
		await expect(c.chat(ask())).rejects.toThrow(
			errors.E_POLARIS_RESPONSE_TOO_LARGE,
		);
		expect(sent).toHaveLength(1);
	});

	it("says which status failed when the error body is empty", async () => {
		const { fetch } = stub(() => new Response("", { status: 500 }));
		await expect(
			provider(fetch, { maxRetries: 0 }).chat(ask()),
		).rejects.toThrow(/unavailable: HTTP 500/);
	});

	it("waits with its own backoff when the provider gives no delay, and honours a retry-after date", async () => {
		const date = new Date(Date.now() - 1_000).toUTCString();
		const { fetch, sent } = stub(
			() => new Response("", { status: 503 }),
			() => new Response("", { status: 503, headers: { "retry-after": date } }),
			json(completion({ content: "ok" })),
		);
		const started = Date.now();
		expect((await provider(fetch).chat(ask())).text).toBe("ok");
		expect(sent).toHaveLength(3);
		expect(Date.now() - started).toBeGreaterThanOrEqual(300);
	});
});
