import { describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import type {
	ChatRequest,
	DriverCall,
	EmbedResponse,
	PolarisDriver,
	StreamEvent,
	Transport,
} from "../src/types.js";
import {
	ask,
	type DriverSpec,
	makeDriver,
	rejection,
	reply,
	waitForAbort,
} from "./helpers.js";

const KEY = "sk-account-0123456789";

function client(
	spec: DriverSpec = {},
	options: {
		timeout?: number;
		maxResponseBytes?: number;
		fetch?: Transport;
	} = {},
) {
	return new Polaris({
		providers: { main: () => makeDriver(spec) },
		...options,
	}).use("main");
}

describe("checks made before anything is sent", () => {
	const image: ChatRequest = {
		messages: [
			{
				role: "user",
				content: [{ type: "image", mediaType: "image/png", data: "AAAA" }],
			},
		],
	};
	const tool = { name: "lookup", description: "", inputSchema: {} };

	it.each([
		["no messages", {}, { messages: [] }, errors.E_POLARIS_INVALID_REQUEST],
		[
			"a zero token limit",
			{},
			{ ...ask(), maxTokens: 0 },
			errors.E_POLARIS_INVALID_REQUEST,
		],
		[
			"two tools with one name",
			{},
			{ ...ask(), tools: [tool, tool] },
			errors.E_POLARIS_INVALID_REQUEST,
		],
		[
			"tools to a driver without tools",
			{ tools: false },
			{ ...ask(), tools: [tool] },
			errors.E_POLARIS_UNSUPPORTED,
		],
		[
			"structured output to a driver without it",
			{ structuredOutput: false },
			{ ...ask(), output: { name: "profile", schema: {} } },
			errors.E_POLARIS_UNSUPPORTED,
		],
		[
			"an image to a driver without images",
			{ images: false },
			image,
			errors.E_POLARIS_UNSUPPORTED,
		],
	])("refuses %s", async (_label, features, request, code) => {
		const chat = vi.fn(async () => reply("never"));
		const error = await rejection(client({ features, chat }).chat(request));
		expect(error).toBeInstanceOf(code);
		expect(chat).not.toHaveBeenCalled();
	});

	it("refuses to stream from a driver without stream(), and to embed without embed()", async () => {
		const c = client();
		expect(c.features).toMatchObject({ streaming: false, embeddings: false });
		await expect(c.stream(ask()).next()).rejects.toThrow(
			/does not support streaming/,
		);
		await expect(c.embed({ inputs: ["x"] })).rejects.toThrow(
			/does not support embeddings/,
		);
	});

	it("refuses a per-call key too short to be one", async () => {
		const chat = vi.fn(async () => reply("never"));
		await expect(
			client({ chat }).chat(ask(), { apiKey: "abc" }),
		).rejects.toThrow(errors.E_POLARIS_INVALID_REQUEST);
		expect(chat).not.toHaveBeenCalled();
	});
});

describe("per-call keys", () => {
	it("hands the call's key to the driver", async () => {
		let seen: DriverCall | undefined;
		await client({
			chat: async (_request, call) => {
				seen = call;
				return reply("ok");
			},
		}).chat(ask(), { apiKey: KEY });
		expect(seen?.apiKey).toBe(KEY);
	});

	it("replaces an error that mentions the key, and keeps nothing of the original", async () => {
		const original = new Error(`401: key ${KEY} refused`, {
			cause: new Error(`header x-api-key: ${KEY}`),
		});
		const error = await rejection(
			client({
				chat: async () => {
					throw original;
				},
			}).chat(ask(), { apiKey: KEY }),
		);

		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
		expect(error).not.toBe(original);
		expect(error).toHaveProperty(
			"message",
			"[polaris] the call to 'test' failed: 401: key [redacted] refused",
		);
		expect(Reflect.get(Object(error), "cause")).toBeUndefined();
		const everything =
			JSON.stringify(error) +
			String(error) +
			Reflect.get(Object(error), "stack");
		expect(everything).not.toContain(KEY);
	});

	it("finds the key in a nested property or in Headers", async () => {
		const original = Object.assign(new Error("request failed"), {
			request: { headers: new Headers({ authorization: `Bearer ${KEY}` }) },
		});
		const error = await rejection(
			client({
				chat: async () => {
					throw original;
				},
			}).chat(ask(), { apiKey: KEY }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
	});

	it("replaces an error too large to scan, rather than risk passing the key", async () => {
		const original = Object.assign(new Error("huge"), {
			items: Array.from({ length: 5_000 }, (_, index) => ({ index })),
		});
		const error = await rejection(
			client({
				chat: async () => {
					throw original;
				},
			}).chat(ask(), { apiKey: KEY }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_FAILED);
	});

	it("lets an error that does not mention the key through untouched", async () => {
		const original = new Error("overloaded");
		const error = await rejection(
			client({
				chat: async () => {
					throw original;
				},
			}).chat(ask(), { apiKey: KEY }),
		);
		expect(error).toBe(original);
	});
});

describe("deadline and cancellation", () => {
	it("raises E_POLARIS_TIMEOUT when the driver honours its signal", async () => {
		let signal: AbortSignal | undefined;
		const error = await rejection(
			client(
				{
					chat: (_request, call) => {
						signal = call.signal;
						return waitForAbort(call.signal);
					},
				},
				{ timeout: 20 },
			).chat(ask()),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_TIMEOUT);
		expect(signal?.aborted).toBe(true);
	});

	it("raises E_POLARIS_TIMEOUT even when the driver ignores its signal", async () => {
		const error = await rejection(
			client({ chat: () => new Promise(() => undefined) }).chat(ask(), {
				timeout: 20,
			}),
		);
		expect(error).toHaveProperty(
			"message",
			"[polaris] the provider call did not finish within 20 ms.",
		);
	});

	it("rejects with the caller's own reason when the caller aborts", async () => {
		const controller = new AbortController();
		const reason = new Error("user left");
		const pending = client({
			chat: (_request, call) => waitForAbort(call.signal),
		}).chat(ask(), { signal: controller.signal });
		controller.abort(reason);
		expect(await rejection(pending)).toBe(reason);
	});

	it("bounds the response body the driver reads through call.fetch", async () => {
		const big: Transport = async () => new Response("x".repeat(64));
		const error = await rejection(
			client(
				{
					chat: async (_request, call) => {
						const response = await call.fetch("https://provider.test/v1");
						await response.text();
						return reply("never");
					},
				},
				{ fetch: big, maxResponseBytes: 16 },
			).chat(ask()),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_RESPONSE_TOO_LARGE);
	});
});

describe("stream", () => {
	const done: StreamEvent = { type: "done", response: reply("hello") };

	async function collect(
		iterable: AsyncIterable<StreamEvent>,
	): Promise<string[]> {
		const types: string[] = [];
		for await (const event of iterable) types.push(event.type);
		return types;
	}

	it("yields the driver's events, ending with done", async () => {
		const c = client({
			async *stream() {
				yield { type: "text", text: "hel" };
				yield { type: "text", text: "lo" };
				yield done;
			},
		});
		expect(await collect(c.stream(ask()))).toEqual(["text", "text", "done"]);
	});

	it("raises E_POLARIS_STREAM_INCOMPLETE when the driver stops before done", async () => {
		const c = client({
			async *stream() {
				yield { type: "text", text: "cut" };
			},
		});
		await expect(collect(c.stream(ask()))).rejects.toThrow(
			errors.E_POLARIS_STREAM_INCOMPLETE,
		);
	});

	it("refuses an event after done", async () => {
		const c = client({
			async *stream() {
				yield done;
				yield { type: "text", text: "late" };
			},
		});
		await expect(collect(c.stream(ask()))).rejects.toThrow(
			/after the final `done`/,
		);
	});

	it("cancels the provider request when the consumer leaves early", async () => {
		let signal: AbortSignal | undefined;
		const cleaned = vi.fn();
		const driver: PolarisDriver["stream"] = async function* (_request, call) {
			signal = call.signal;
			try {
				yield { type: "text", text: "first" };
				await waitForAbort(call.signal);
			} finally {
				cleaned();
			}
		};
		for await (const event of client({ stream: driver }).stream(ask())) {
			expect(event.type).toBe("text");
			break;
		}
		expect(signal?.aborted).toBe(true);
		expect(cleaned).toHaveBeenCalled();
	});
});

describe("embed", () => {
	const embedding = (
		vectors: Float32Array[],
		dimensions = 2,
	): EmbedResponse => ({
		provider: "test",
		model: "e",
		dimensions,
		vectors,
		usage: { inputTokens: 3 },
	});

	it("returns one vector per input", async () => {
		const c = client({
			embed: async (request) =>
				embedding(request.inputs.map(() => new Float32Array([0.1, 0.2]))),
		});
		const response = await c.embed({ inputs: ["a", "b"] });
		expect(response.vectors).toHaveLength(2);
	});

	it("refuses an empty input list before sending", async () => {
		const embed = vi.fn(async () => embedding([]));
		await expect(client({ embed }).embed({ inputs: [] })).rejects.toThrow(
			errors.E_POLARIS_INVALID_REQUEST,
		);
		expect(embed).not.toHaveBeenCalled();
	});

	it("refuses a driver answer with the wrong number of vectors", async () => {
		const c = client({
			embed: async () => embedding([new Float32Array([1, 2])]),
		});
		await expect(c.embed({ inputs: ["a", "b"] })).rejects.toThrow(
			/1 vectors for 2 inputs/,
		);
	});

	it("refuses vectors that do not match the announced dimensions", async () => {
		const c = client({
			embed: async () => embedding([new Float32Array([1, 2, 3])], 2),
		});
		await expect(c.embed({ inputs: ["a"] })).rejects.toThrow(
			errors.E_POLARIS_INVALID_RESPONSE,
		);
	});
});
