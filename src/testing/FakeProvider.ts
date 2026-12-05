/**
 * A provider that answers from a script, for tests: no network, no key.
 *
 *   const fake = polaris.fake()
 *   fake.reply('Bonjour')
 *   await myAssistant.answer('hi')
 *   fake.assertSent((request) => request.system?.includes('newcomer'))
 *   polaris.restore()
 *
 * Every provider of the manager answers from the fake until `restore()`. It
 * records each call, and reports usage, so cost and budget code runs as it
 * would against a provider.
 */

import {
	E_POLARIS_ASSERTION_FAILED,
	E_POLARIS_FAKE_NO_REPLY,
} from "../errors.js";
import { createResponse } from "../response.js";
import type {
	AssistantPart,
	ChatRequest,
	ChatResponse,
	DriverCall,
	DriverFeatures,
	EmbedRequest,
	EmbedResponse,
	PolarisDriver,
	StopReason,
	StreamEvent,
	ToolCallPart,
	Usage,
} from "../types.js";

/** One scripted reply. */
export interface FakeReply {
	readonly text?: string;
	readonly reasoning?: string;
	readonly toolCalls?: readonly {
		readonly name: string;
		readonly input: unknown;
		readonly id?: string;
	}[];
	/** Default: `tool_use` when the reply calls tools, `end` otherwise. */
	readonly stopReason?: StopReason;
	readonly usage?: Partial<Usage>;
	/** Default: the request's model, or the fake's. */
	readonly model?: string;
	/** How a stream sends the text. Default: the whole text in one event. */
	readonly chunks?: readonly string[];
}

export interface FakeOptions {
	/** What the fake provider supports. Default: everything. */
	readonly features?: Partial<DriverFeatures>;
	/** The model it answers with when a request names none. Default `fake-model`. */
	readonly model?: string;
	/** Its embedding model. Default `fake-embedding`. */
	readonly embeddingModel?: string;
	/** The length of the vectors it returns. Default 8. */
	readonly dimensions?: number;
	/** Its output limit for a request that sets none, for budget estimates. Default 1 000. */
	readonly maxTokens?: number;
}

/** A call the fake received. */
export interface FakeCall {
	readonly operation: "chat" | "stream" | "embed";
	/** The provider's name in the config. */
	readonly provider: string;
	readonly request: ChatRequest | EmbedRequest;
	/** The per-call key, if one was given. */
	readonly apiKey: string | undefined;
}

type Step = (request: ChatRequest) => ChatResponse | Promise<never>;

export class FakeProvider {
	readonly #options: FakeOptions;
	readonly #steps: Step[] = [];
	readonly #calls: FakeCall[] = [];
	#embedding: (input: string) => readonly number[];

	constructor(options: FakeOptions = {}) {
		this.#options = options;
		const dimensions = options.dimensions ?? 8;
		this.#embedding = (input) => deterministicVector(input, dimensions);
	}

	/** Answer the next request with `reply`: a text, or a scripted reply. */
	reply(reply: string | FakeReply): this {
		const scripted: FakeReply =
			typeof reply === "string" ? { text: reply } : reply;
		this.#steps.push((request) => this.#response(request, scripted));
		return this;
	}

	/**
	 * Answer the next request with `value` as structured output: as JSON text
	 * when the request asks for structured output, as a call to its tool when
	 * it asks through a tool.
	 */
	replyJson(
		value: unknown,
		extra: Omit<FakeReply, "text" | "toolCalls"> = {},
	): this {
		this.#steps.push((request) => {
			const tool =
				request.output === undefined ? request.tools?.[0] : undefined;
			return this.#response(
				request,
				tool
					? { ...extra, toolCalls: [{ name: tool.name, input: value }] }
					: { ...extra, text: JSON.stringify(value) },
			);
		});
		return this;
	}

	/** Answer the next request with a call to the tool `name`. */
	callTool(name: string, input: unknown, id?: string): this {
		return this.reply({
			toolCalls: [{ name, input, ...(id !== undefined ? { id } : {}) }],
		});
	}

	/** Make the next request fail with `error`. */
	fail(error: unknown): this {
		this.#steps.push(() => Promise.reject(error));
		return this;
	}

	/** Compute each input's vector with `embed` instead of the fake's own. */
	embedWith(embed: (input: string) => readonly number[]): this {
		this.#embedding = embed;
		return this;
	}

	/** Every call received, in order. */
	get calls(): readonly FakeCall[] {
		return this.#calls;
	}

	/** The chat and stream requests received, in order. */
	get requests(): readonly ChatRequest[] {
		return this.#calls.flatMap((call) =>
			call.operation === "embed" || !isChat(call.request) ? [] : [call.request],
		);
	}

	/** Replies scripted and not used yet. */
	get pending(): number {
		return this.#steps.length;
	}

	/** Fail unless a chat or stream request matching `matches` was received. */
	assertSent(matches: (request: ChatRequest) => boolean = () => true): void {
		if (!this.requests.some(matches)) {
			throw new E_POLARIS_ASSERTION_FAILED([
				"assertSent",
				`no request out of ${this.requests.length} matched`,
			]);
		}
	}

	/** Fail if a chat or stream request matching `matches` was received. */
	assertNotSent(matches: (request: ChatRequest) => boolean = () => true): void {
		const count = this.requests.filter(matches).length;
		if (count > 0) {
			throw new E_POLARIS_ASSERTION_FAILED([
				"assertNotSent",
				`${count} requests matched`,
			]);
		}
	}

	/** Fail unless exactly `count` chat and stream requests were received. */
	assertSentCount(count: number): void {
		if (this.requests.length !== count) {
			throw new E_POLARIS_ASSERTION_FAILED([
				"assertSentCount",
				`expected ${count} requests, received ${this.requests.length}`,
			]);
		}
	}

	/** The driver this fake stands in with, for the provider named `name`. */
	driver(name: string): PolarisDriver {
		const options = this.#options;
		const record = (
			operation: FakeCall["operation"],
			request: ChatRequest | EmbedRequest,
			call: DriverCall,
		) => this.#record(operation, name, request, call);
		const next = (request: ChatRequest) => this.#next(request);
		const chunksOf = (response: ChatResponse) => this.#chunks.get(response);
		const embed = (request: EmbedRequest) => this.#embed(request);
		return {
			provider: "fake",
			features: {
				tools: true,
				structuredOutput: true,
				images: true,
				serverTools: true,
				...options.features,
			},
			defaults: {
				model: options.model ?? "fake-model",
				embeddingModel: options.embeddingModel ?? "fake-embedding",
				maxTokens: options.maxTokens ?? 1_000,
				streamMaxTokens: options.maxTokens ?? 1_000,
			},
			async chat(request, call) {
				record("chat", request, call);
				return next(request);
			},
			async *stream(request, call) {
				record("stream", request, call);
				const response = await next(request);
				yield* streamOf(response, chunksOf(response));
			},
			async embed(request, call) {
				record("embed", request, call);
				return embed(request);
			},
		};
	}

	/** The chunks a reply streams its text in, when it was scripted with some. */
	readonly #chunks = new WeakMap<ChatResponse, readonly string[]>();

	#record(
		operation: FakeCall["operation"],
		provider: string,
		request: ChatRequest | EmbedRequest,
		call: DriverCall,
	): void {
		this.#calls.push({ operation, provider, request, apiKey: call.apiKey });
	}

	async #next(request: ChatRequest): Promise<ChatResponse> {
		const step = this.#steps.shift();
		if (step === undefined) throw new E_POLARIS_FAKE_NO_REPLY();
		return step(request);
	}

	#response(request: ChatRequest, reply: FakeReply): ChatResponse {
		const calls: ToolCallPart[] = (reply.toolCalls ?? []).map(
			(call, index) => ({
				type: "tool_call",
				id: call.id ?? `call_${this.#calls.length}_${index}`,
				name: call.name,
				input: call.input,
			}),
		);
		const content: AssistantPart[] = [];
		if (reply.reasoning !== undefined)
			content.push({ type: "reasoning", text: reply.reasoning });
		if (reply.text !== undefined && reply.text !== "")
			content.push({ type: "text", text: reply.text });
		content.push(...calls);
		const response = createResponse({
			id: `fake_${this.#calls.length}`,
			provider: "fake",
			model:
				reply.model ?? request.model ?? this.#options.model ?? "fake-model",
			content,
			stopReason: reply.stopReason ?? (calls.length > 0 ? "tool_use" : "end"),
			usage: { inputTokens: 10, outputTokens: 10, ...reply.usage },
		});
		if (reply.chunks !== undefined) this.#chunks.set(response, reply.chunks);
		return response;
	}

	#embed(request: EmbedRequest): EmbedResponse {
		const vectors = request.inputs.map((input) =>
			Float32Array.from(this.#embedding(input)),
		);
		return {
			provider: "fake",
			model: request.model ?? this.#options.embeddingModel ?? "fake-embedding",
			dimensions: vectors[0]?.length ?? 0,
			vectors,
			usage: {
				inputTokens: request.inputs.reduce(
					(total, input) => total + input.length,
					0,
				),
			},
		};
	}
}

/** The events a stream of `response` yields: reasoning, the text in chunks, the tool calls, done. */
function* streamOf(
	response: ChatResponse,
	chunks: readonly string[] | undefined,
): Generator<StreamEvent> {
	for (const part of response.message.content) {
		if (part.type === "reasoning") yield { type: "reasoning", text: part.text };
	}
	for (const text of chunks ?? (response.text === "" ? [] : [response.text])) {
		yield { type: "text", text };
	}
	for (const call of response.toolCalls) yield { type: "tool_call", call };
	yield { type: "done", response };
}

/** A vector that depends only on the text: the same input always lands at the same place. */
function deterministicVector(input: string, dimensions: number): number[] {
	const vector = new Array<number>(dimensions).fill(0);
	for (let index = 0; index < input.length; index++) {
		const slot = index % dimensions;
		vector[slot] = ((vector[slot] ?? 0) + input.charCodeAt(index)) % 1_000;
	}
	const norm = Math.hypot(...vector) || 1;
	return vector.map((value) => value / norm);
}

function isChat(request: ChatRequest | EmbedRequest): request is ChatRequest {
	return "messages" in request;
}
