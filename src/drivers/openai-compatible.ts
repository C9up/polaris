/**
 * The OpenAI-compatible driver: every endpoint that speaks OpenAI's chat
 * completions API (Groq, Cloudflare Workers AI, Infomaniak, a local Ollama,
 * OpenAI itself), over plain `fetch`.
 *
 * What a given model can do varies from one service to the next, so the
 * provider config declares it; polaris refuses the rest before sending.
 */

import {
	E_POLARIS_INVALID_CONFIG,
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_INVALID_RESPONSE,
	E_POLARIS_PROVIDER_UNAVAILABLE,
	E_POLARIS_PROVIDER_UNREACHABLE,
	E_POLARIS_STREAM_INCOMPLETE,
} from "../errors.js";
import {
	createResponse,
	isTokenCount,
	type ResponseInput,
} from "../response.js";
import type {
	AssistantPart,
	ChatRequest,
	ChatResponse,
	DriverCall,
	DriverDefaults,
	DriverFeatures,
	EmbedRequest,
	EmbedResponse,
	Message,
	PolarisDriver,
	ProviderFactory,
	StopReason,
	StreamEvent,
	ToolCallPart,
	UserPart,
} from "../types.js";
import { errorForStatus } from "./status.js";

const DEFAULT_NAME = "openai-compatible";
const DEFAULT_MAX_TOKENS = 16_000;
/** Statuses worth sending again besides 5xx: timeout, conflict, rate limit, Groq's capacity. */
const RETRYABLE = new Set([408, 409, 429, 498]);
const MAX_RETRY_DELAY = 60_000;
const BASE_RETRY_DELAY = 500;
/** Inputs per embedding request: well under OpenAI's 2048, for services that take fewer. */
const DEFAULT_EMBEDDING_BATCH = 128;
/**
 * The most tool calls one reply is read with. Far above what a run lets
 * through (`maxToolCalls`): this only stops a broken or hostile reply from
 * growing without end while it is read.
 */
const MAX_REPLY_TOOL_CALLS = 256;
/** The longest server-sent event read, in characters: a chunk is far shorter. */
const MAX_EVENT_LENGTH = 4 * 1024 * 1024;

export interface OpenAICompatibleConfig {
	/** The API's base URL, up to and including `/v1`: `http://localhost:11434/v1`. */
	readonly baseURL: string;
	/** The chat model every request uses unless it names another. */
	readonly model: string;
	/** Sent as a bearer token. Leave it out for a local server that needs none. */
	readonly apiKey?: string;
	/**
	 * The provider's name in responses and in `providerOptions` (`groq`,
	 * `ollama`…). Default `openai-compatible`.
	 */
	readonly name?: string;
	/** The embedding model. Without it, the provider does not embed. */
	readonly embeddingModel?: string;
	/**
	 * Inputs sent per embedding request; a longer list is split into batches
	 * sent one after the other, its order kept. Default 128.
	 */
	readonly embeddingBatchSize?: number;
	/**
	 * What the model supports. Default: tools and structured output on,
	 * images off. Declare what your model does, and polaris refuses the rest
	 * before sending.
	 */
	readonly features?: Partial<DriverFeatures>;
	/** Output limit when a request sets none. Default 16 000. */
	readonly maxTokens?: number;
	/**
	 * The field the output limit is sent in. Default `max_tokens`, which Ollama
	 * and Workers AI read; Infomaniak reads only `max_completion_tokens`.
	 */
	readonly maxTokensField?: "max_tokens" | "max_completion_tokens";
	/**
	 * Ask a stream for its token usage (`stream_options.include_usage`).
	 * Default true; turn it off for a service that rejects the field.
	 */
	readonly streamUsage?: boolean;
	/** Retries of a rate-limited, overloaded or failed request. Default 2. */
	readonly maxRetries?: number;
	/** Further headers sent with every request. */
	readonly headers?: Readonly<Record<string, string>>;
}

/** A provider factory for an OpenAI-compatible endpoint. */
export function openaiCompatible(
	config: OpenAICompatibleConfig,
): ProviderFactory {
	return () => new OpenAICompatibleDriver(config);
}

interface PartialCall {
	id: string;
	name: string;
	arguments: string;
	/**
	 * The call's fields polaris does not model, such as Gemini's
	 * `extra_content.google.thought_signature`, which the service requires
	 * back on the next turn.
	 */
	extra: Record<string, unknown>;
}

/** A tool call's fields polaris models; every other one is kept as it came. */
const MODELLED_CALL_FIELDS = new Set(["index", "id", "type", "function"]);

/** Copy the fields of `raw` polaris does not model into `extra`. */
function keepExtraFields(
	raw: Record<string, unknown>,
	extra: Record<string, unknown>,
): void {
	for (const [key, value] of Object.entries(raw)) {
		if (!MODELLED_CALL_FIELDS.has(key)) extra[key] = value;
	}
}

interface StreamState {
	id: string;
	model: string;
	text: string;
	reasoning: string;
	calls: Map<number, PartialCall>;
	finish: string | undefined;
	usage: ResponseInput["usage"];
	done: boolean;
}

class OpenAICompatibleDriver implements PolarisDriver {
	readonly provider: string;
	readonly features: DriverFeatures;
	readonly defaults: DriverDefaults;
	/** The configured key and every header value: an `api-key`, a gateway token... */
	readonly secrets: readonly string[];
	readonly embed?: (
		request: EmbedRequest,
		call: DriverCall,
	) => Promise<EmbedResponse>;
	readonly #config: OpenAICompatibleConfig;
	readonly #base: string;

	constructor(config: OpenAICompatibleConfig) {
		const base = typeof config.baseURL === "string" ? config.baseURL : "";
		if (!URL.canParse(base) || !/^https?:$/.test(new URL(base).protocol)) {
			throw new E_POLARIS_INVALID_CONFIG([
				"the OpenAI-compatible driver needs a `baseURL` starting with http:// or https://",
			]);
		}
		if (typeof config.model !== "string" || config.model.trim() === "") {
			throw new E_POLARIS_INVALID_CONFIG([
				"the OpenAI-compatible driver needs a `model`",
			]);
		}
		if (config.maxTokens !== undefined && !isCount(config.maxTokens)) {
			throw new E_POLARIS_INVALID_CONFIG([
				"the OpenAI-compatible driver's `maxTokens` must be a positive integer",
			]);
		}
		if (
			config.embeddingBatchSize !== undefined &&
			!isCount(config.embeddingBatchSize)
		) {
			throw new E_POLARIS_INVALID_CONFIG([
				"the OpenAI-compatible driver's `embeddingBatchSize` must be a positive integer",
			]);
		}
		if (
			config.maxRetries !== undefined &&
			!(Number.isInteger(config.maxRetries) && config.maxRetries >= 0)
		) {
			throw new E_POLARIS_INVALID_CONFIG([
				"the OpenAI-compatible driver's `maxRetries` must be an integer, 0 or more",
			]);
		}
		this.#config = config;
		this.#base = base.replace(/\/+$/, "");
		this.provider = config.name ?? DEFAULT_NAME;
		this.features = {
			tools: true,
			structuredOutput: true,
			images: false,
			...config.features,
		};
		this.defaults = {
			model: config.model,
			embeddingModel: config.embeddingModel,
			maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
			streamMaxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
		};
		this.secrets = [
			...(config.apiKey !== undefined ? [config.apiKey] : []),
			...Object.values(config.headers ?? {}),
		];
		const embeddingModel = config.embeddingModel;
		if (embeddingModel !== undefined) {
			this.embed = (request, call) =>
				this.#embed(embeddingModel, request, call);
		}
	}

	async chat(request: ChatRequest, call: DriverCall): Promise<ChatResponse> {
		const response = await this.#post(
			"/chat/completions",
			this.#body(request, false),
			call,
		);
		const body = parseJson(await response.text(), this.provider);
		return this.#toResponse(body, request);
	}

	async *stream(
		request: ChatRequest,
		call: DriverCall,
	): AsyncGenerator<StreamEvent, void, undefined> {
		const response = await this.#post(
			"/chat/completions",
			this.#body(request, true),
			call,
		);
		if (response.body === null) {
			throw new E_POLARIS_STREAM_INCOMPLETE([this.provider]);
		}

		const state: StreamState = {
			id: "",
			model: "",
			text: "",
			reasoning: "",
			calls: new Map(),
			finish: undefined,
			usage: undefined,
			done: false,
		};
		for await (const data of serverSentData(response.body, this.provider)) {
			if (data === "[DONE]") {
				state.done = true;
				break;
			}
			yield* this.#readChunk(parseJson(data, this.provider), state);
		}
		if (!state.done && state.finish === undefined) {
			throw new E_POLARIS_STREAM_INCOMPLETE([this.provider]);
		}

		const calls = [...state.calls.entries()]
			.sort(([a], [b]) => a - b)
			.map(([, partial]) => toToolCall(partial, this.provider));
		for (const toolCall of calls) yield { type: "tool_call", call: toolCall };

		yield {
			type: "done",
			response: createResponse({
				id: state.id,
				provider: this.provider,
				model: state.model || (request.model ?? this.#config.model),
				content: assistantContent(state.reasoning, state.text, calls),
				stopReason: toStopReason(state.finish, calls.length > 0),
				usage: state.usage,
			}),
		};
	}

	*#readChunk(
		chunk: Record<string, unknown>,
		state: StreamState,
	): Generator<StreamEvent> {
		// Ollama reports an error met mid-stream in a data line, under a 200.
		if (chunk.error !== undefined) {
			throw new E_POLARIS_PROVIDER_UNAVAILABLE([
				this.provider,
				errorMessage(chunk) ?? "the stream reported an error",
			]);
		}
		if (typeof chunk.id === "string") state.id = chunk.id;
		if (typeof chunk.model === "string") state.model = chunk.model;
		if (isRecord(chunk.usage)) state.usage = toUsage(chunk.usage);

		const choice = first(chunk.choices);
		if (choice === undefined) return;
		if (typeof choice.finish_reason === "string") {
			state.finish = choice.finish_reason;
		}
		const delta = isRecord(choice.delta) ? choice.delta : {};
		const reasoning = reasoningOf(delta);
		if (reasoning !== "") {
			state.reasoning += reasoning;
			yield { type: "reasoning", text: reasoning };
		}
		if (typeof delta.content === "string" && delta.content !== "") {
			state.text += delta.content;
			yield { type: "text", text: delta.content };
		}
		// A tool call arrives in fragments, joined by their `index`.
		for (const fragment of list(delta.tool_calls)) {
			if (!isRecord(fragment)) continue;
			const index = typeof fragment.index === "number" ? fragment.index : 0;
			if (!state.calls.has(index))
				checkCallCount(state.calls.size + 1, this.provider);
			const partial = state.calls.get(index) ?? {
				id: "",
				name: "",
				arguments: "",
				extra: {},
			};
			if (typeof fragment.id === "string") partial.id = fragment.id;
			keepExtraFields(fragment, partial.extra);
			const fn = isRecord(fragment.function) ? fragment.function : {};
			if (typeof fn.name === "string") partial.name += fn.name;
			if (typeof fn.arguments === "string") partial.arguments += fn.arguments;
			state.calls.set(index, partial);
		}
	}

	/**
	 * Embed `request.inputs` in batches of `embeddingBatchSize`, one after the
	 * other, and join the vectors back in input order.
	 */
	async #embed(
		defaultModel: string,
		request: EmbedRequest,
		call: DriverCall,
	): Promise<EmbedResponse> {
		const size = this.#config.embeddingBatchSize ?? DEFAULT_EMBEDDING_BATCH;
		const vectors: Float32Array[] = [];
		let inputTokens = 0;
		let usageUnknown = false;
		let model = request.model ?? defaultModel;
		for (let start = 0; start < request.inputs.length; start += size) {
			const batch = request.inputs.slice(start, start + size);
			const answer = await this.#embedBatch(
				request.model ?? defaultModel,
				batch,
				request.dimensions,
				call,
			);
			if (answer.vectors.length !== batch.length) {
				throw new E_POLARIS_INVALID_RESPONSE([
					this.provider,
					`${answer.vectors.length} vectors for a batch of ${batch.length} inputs`,
				]);
			}
			vectors.push(...answer.vectors);
			if (isTokenCount(answer.inputTokens)) inputTokens += answer.inputTokens;
			else usageUnknown = true;
			model = answer.model;
		}
		// polaris then checks that every vector has this length, across batches.
		return {
			provider: this.provider,
			model,
			dimensions: vectors[0]?.length ?? 0,
			vectors,
			usage: { inputTokens },
			...(usageUnknown ? { usageUnknown } : {}),
		};
	}

	async #embedBatch(
		model: string,
		inputs: readonly string[],
		dimensions: number | undefined,
		call: DriverCall,
	): Promise<{ model: string; vectors: Float32Array[]; inputTokens: unknown }> {
		const response = await this.#post(
			"/embeddings",
			{
				model,
				input: [...inputs],
				encoding_format: "float",
				...(dimensions !== undefined ? { dimensions } : {}),
			},
			call,
		);
		const body = parseJson(await response.text(), this.provider);
		const rows = list(body.data)
			.filter(isRecord)
			.map((row, position) => ({
				index: typeof row.index === "number" ? row.index : position,
				embedding: list(row.embedding),
			}))
			.sort((a, b) => a.index - b.index);
		const vectors = rows.map((row) => {
			const numbers = row.embedding.filter(
				(value): value is number => typeof value === "number",
			);
			if (numbers.length !== row.embedding.length) {
				throw new E_POLARIS_INVALID_RESPONSE([
					this.provider,
					"an embedding holds something other than numbers",
				]);
			}
			return Float32Array.from(numbers);
		});
		return {
			model: typeof body.model === "string" ? body.model : model,
			vectors,
			// As reported: `#embed` adds it up only when it can be a count.
			inputTokens: isRecord(body.usage) ? body.usage.prompt_tokens : undefined,
		};
	}

	#body(request: ChatRequest, streaming: boolean): Record<string, unknown> {
		const config = this.#config;
		const tools = request.tools ?? [];
		const output = request.output;
		return {
			...providerOptions(request, this.provider),
			model: request.model ?? config.model,
			messages: toMessages(request, this.provider),
			[config.maxTokensField ?? "max_tokens"]:
				request.maxTokens ?? config.maxTokens ?? DEFAULT_MAX_TOKENS,
			// Sent either way: Infomaniak streams unless told not to.
			stream: streaming,
			...(streaming && config.streamUsage !== false
				? { stream_options: { include_usage: true } }
				: {}),
			...(tools.length > 0
				? {
						tools: tools.map((tool) => ({
							type: "function",
							function: {
								name: tool.name,
								description: tool.description,
								parameters: tool.inputSchema,
							},
						})),
					}
				: {}),
			...(request.toolChoice !== undefined
				? { tool_choice: request.toolChoice }
				: {}),
			...(request.stopSequences !== undefined
				? { stop: [...request.stopSequences] }
				: {}),
			...(request.effort !== undefined
				? { reasoning_effort: request.effort }
				: {}),
			...(output !== undefined
				? {
						response_format: {
							type: "json_schema",
							json_schema: {
								name: output.name,
								schema: output.schema,
								...(output.description !== undefined
									? { description: output.description }
									: {}),
							},
						},
					}
				: {}),
		};
	}

	/**
	 * POST `body`, retrying what is worth retrying, and hand back the first
	 * successful response. Every failure past the retries is a polaris error.
	 */
	async #post(
		path: string,
		body: Record<string, unknown>,
		call: DriverCall,
	): Promise<Response> {
		const config = this.#config;
		const apiKey = call.apiKey ?? config.apiKey;
		const headers: Record<string, string> = {
			...config.headers,
			"content-type": "application/json",
			accept: "application/json",
			...(apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {}),
		};
		const retries = config.maxRetries ?? 2;

		for (let attempt = 0; ; attempt++) {
			let response: Response;
			try {
				response = await call.fetch(`${this.#base}${path}`, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					signal: call.signal,
				});
			} catch (error) {
				if (call.signal.aborted || isPolarisError(error)) throw error;
				if (attempt < retries) {
					await sleep(backoff(attempt, undefined), call.signal);
					continue;
				}
				throw new E_POLARIS_PROVIDER_UNREACHABLE(
					[
						this.provider,
						error instanceof Error ? error.message : String(error),
					],
					{ cause: error },
				);
			}
			if (response.ok) return response;

			const retryable =
				RETRYABLE.has(response.status) || response.status >= 500;
			if (retryable && attempt < retries) {
				await response.body?.cancel().catch(() => undefined);
				await sleep(backoff(attempt, response.headers), call.signal);
				continue;
			}
			throw await this.#failure(response);
		}
	}

	async #failure(response: Response): Promise<Error> {
		const text = await response.text().catch(() => "");
		let message: string | undefined;
		try {
			const body: unknown = JSON.parse(text);
			message = isRecord(body) ? errorMessage(body) : undefined;
		} catch {
			message = undefined;
		}
		const detail = message ?? (text.slice(0, 300) || `HTTP ${response.status}`);
		const id = response.headers.get("x-request-id");
		return errorForStatus(
			this.provider,
			response.status,
			id ? `${detail} (request ${id})` : detail,
		);
	}

	#toResponse(
		body: Record<string, unknown>,
		request: ChatRequest,
	): ChatResponse {
		const choice = first(body.choices);
		const message =
			choice !== undefined && isRecord(choice.message)
				? choice.message
				: undefined;
		if (message === undefined) {
			throw new E_POLARIS_INVALID_RESPONSE([
				this.provider,
				"the reply has no message",
			]);
		}
		const rawCalls = list(message.tool_calls);
		checkCallCount(rawCalls.length, this.provider);
		const calls = rawCalls.filter(isRecord).map((raw) => {
			const fn = isRecord(raw.function) ? raw.function : {};
			const extra: Record<string, unknown> = {};
			keepExtraFields(raw, extra);
			return toToolCall(
				{
					id: typeof raw.id === "string" ? raw.id : "",
					name: typeof fn.name === "string" ? fn.name : "",
					arguments: typeof fn.arguments === "string" ? fn.arguments : "",
					extra,
				},
				this.provider,
			);
		});
		const text = typeof message.content === "string" ? message.content : "";
		return createResponse({
			id: typeof body.id === "string" ? body.id : "",
			provider: this.provider,
			model:
				typeof body.model === "string"
					? body.model
					: (request.model ?? this.#config.model),
			content: assistantContent(reasoningOf(message), text, calls),
			stopReason: toStopReason(
				typeof choice?.finish_reason === "string"
					? choice.finish_reason
					: undefined,
				calls.length > 0,
			),
			usage: toUsage(body.usage),
		});
	}
}

/** Reasoning, then text, then tool calls: the order a reply is written in. */
function assistantContent(
	reasoning: string,
	text: string,
	calls: readonly ToolCallPart[],
): AssistantPart[] {
	const content: AssistantPart[] = [];
	if (reasoning !== "") content.push({ type: "reasoning", text: reasoning });
	if (text !== "") content.push({ type: "text", text });
	content.push(...calls);
	return content;
}

/** The chat messages, the system prompt first. */
function toMessages(
	request: ChatRequest,
	provider: string,
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	if (request.system !== undefined) {
		out.push({ role: "system", content: request.system });
	}
	for (const message of request.messages) {
		out.push(...toMessage(message, provider));
	}
	return out;
}

/**
 * The fields a tool call came with from `provider` and polaris does not
 * model, to send back as they were; nothing for another provider's call.
 */
function extraFieldsOf(
	part: ToolCallPart,
	provider: string,
): Record<string, unknown> {
	const origin = part.origin;
	if (origin?.provider !== provider || !isRecord(origin.block)) return {};
	const extra: Record<string, unknown> = {};
	keepExtraFields(origin.block, extra);
	return extra;
}

function toMessage(
	message: Message,
	provider: string,
): Record<string, unknown>[] {
	if (message.role === "assistant") {
		if (typeof message.content === "string") {
			return [{ role: "assistant", content: message.content }];
		}
		// Reasoning and another provider's blocks have no place in this API's
		// history: it rebuilds nothing from them.
		const text = message.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("");
		const calls = message.content
			.filter((part): part is ToolCallPart => part.type === "tool_call")
			.map((part) => ({
				// First, so a kept field can never replace the call's own.
				...extraFieldsOf(part, provider),
				id: part.id,
				type: "function",
				function: {
					name: part.name,
					arguments: JSON.stringify(part.input ?? {}),
				},
			}));
		if (text === "" && calls.length === 0) return [];
		return [
			{
				role: "assistant",
				content: text === "" ? null : text,
				...(calls.length > 0 ? { tool_calls: calls } : {}),
			},
		];
	}

	if (typeof message.content === "string") {
		return [{ role: "user", content: message.content }];
	}
	// A tool result is a message of its own here, and must follow the
	// assistant turn that asked for it: results first, then the user's parts.
	const results = message.content
		.filter((part) => part.type === "tool_result")
		.map((part) => ({
			role: "tool",
			tool_call_id: part.toolCallId,
			content: part.content,
		}));
	const rest = message.content.filter(
		(part): part is Exclude<UserPart, { type: "tool_result" }> =>
			part.type !== "tool_result",
	);
	if (rest.length === 0) return results;
	const content = rest.every((part) => part.type === "text")
		? rest.map((part) => (part.type === "text" ? part.text : "")).join("\n")
		: rest.map((part) =>
				part.type === "text"
					? { type: "text", text: part.text }
					: {
							type: "image_url",
							image_url: { url: `data:${part.mediaType};base64,${part.data}` },
						},
			);
	return [...results, { role: "user", content }];
}

function toToolCall(partial: PartialCall, provider: string): ToolCallPart {
	let input: unknown = {};
	if (partial.arguments.trim() !== "") {
		try {
			input = JSON.parse(partial.arguments);
		} catch {
			// Left as the string the model wrote: the application's validation
			// refuses it, instead of polaris guessing what was meant.
			input = partial.arguments;
		}
	}
	const call: ToolCallPart = {
		type: "tool_call",
		id: partial.id,
		name: partial.name,
		input,
	};
	// Only a call that carries such fields gets an origin: the others stay as
	// plain as every other provider's.
	return Object.keys(partial.extra).length === 0
		? call
		: { ...call, origin: { provider, block: partial.extra } };
}

/** Reasoning text where each service puts it: Groq and Ollama `reasoning`, Workers AI `reasoning_content`. */
function reasoningOf(value: Record<string, unknown>): string {
	if (typeof value.reasoning === "string") return value.reasoning;
	if (typeof value.reasoning_content === "string") {
		return value.reasoning_content;
	}
	return "";
}

function toStopReason(
	reason: string | undefined,
	hasToolCalls: boolean,
): StopReason {
	// Some servers (Ollama) finish a turn that calls tools with `stop`.
	if (hasToolCalls) return "tool_use";
	switch (reason) {
		case "stop":
			return "end";
		case "length":
			return "max_tokens";
		case "tool_calls":
		case "function_call":
			return "tool_use";
		case "content_filter":
			return "content_filter";
		default:
			return "other";
	}
}

/**
 * The usage of a reply, as reported: `createResponse` checks the counts, and
 * marks the response's usage unknown when one cannot be right. A body with
 * no `prompt_tokens` reported none.
 */
function toUsage(usage: unknown): ResponseInput["usage"] {
	if (!isRecord(usage) || usage.prompt_tokens === undefined) return undefined;
	const details = isRecord(usage.prompt_tokens_details)
		? usage.prompt_tokens_details
		: {};
	// `prompt_tokens` counts the cached tokens too; polaris's input count does
	// not. More cached tokens than prompt tokens leaves a negative count.
	const cached = details.cached_tokens ?? 0;
	return {
		inputTokens:
			typeof usage.prompt_tokens === "number" && typeof cached === "number"
				? usage.prompt_tokens - cached
				: usage.prompt_tokens,
		outputTokens: usage.completion_tokens,
		cacheReadTokens: cached,
		cacheWriteTokens: 0,
	};
}

/**
 * The message of an error body: OpenAI's `{ error: { message } }`, Ollama's
 * `{ error: "…" }`, Cloudflare's `{ errors: [{ message }] }`.
 */
function errorMessage(body: Record<string, unknown>): string | undefined {
	if (typeof body.error === "string") return body.error;
	if (isRecord(body.error) && typeof body.error.message === "string") {
		return body.error.message;
	}
	const firstError = first(body.errors);
	if (firstError !== undefined && typeof firstError.message === "string") {
		return firstError.message;
	}
	return undefined;
}

function providerOptions(
	request: ChatRequest,
	provider: string,
): Record<string, unknown> {
	const value: unknown = request.providerOptions?.[provider];
	if (value === undefined) return {};
	if (!isRecord(value)) {
		throw new E_POLARIS_INVALID_REQUEST([
			`providerOptions.${provider} must be an object of request fields`,
		]);
	}
	return { ...value };
}

function parseJson(text: string, provider: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new E_POLARIS_INVALID_RESPONSE([provider, "the reply is not JSON"]);
	}
	if (!isRecord(value)) {
		throw new E_POLARIS_INVALID_RESPONSE([
			provider,
			"the reply is not a JSON object",
		]);
	}
	return value;
}

/**
 * The `data:` payloads of a server-sent event stream, lines rejoined across
 * chunks. Linear in the stream's size: a line still open is kept in pieces,
 * joined once its end arrives, and only the text just received is searched
 * for a line end. An event longer than {@link MAX_EVENT_LENGTH} is refused:
 * one chunk of a reply is never that long, and holding it would only feed a
 * runaway or hostile stream.
 */
async function* serverSentData(
	body: ReadableStream<Uint8Array>,
	provider: string,
): AsyncGenerator<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let pending: string[] = [];
	let data: string[] = [];
	// Characters held for the event being read: its data lines and the open line.
	let held = 0;
	const hold = (length: number): void => {
		held += length;
		if (held > MAX_EVENT_LENGTH) {
			throw new E_POLARIS_INVALID_RESPONSE([
				provider,
				`a server-sent event is longer than ${MAX_EVENT_LENGTH} characters`,
			]);
		}
	};
	// One whole line; the event's payload when the line ends it.
	const line = (raw: string): string | undefined => {
		const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (text === "") {
			const event = data.length > 0 ? data.join("\n") : undefined;
			data = [];
			held = 0;
			return event;
		}
		if (text.startsWith("data:")) {
			data.push(text.slice(text.startsWith("data: ") ? 6 : 5));
		} else {
			// A comment or another field: not part of the event's payload.
			held -= raw.length;
		}
		return undefined;
	};
	const read = function* (text: string): Generator<string> {
		let start = 0;
		let newline = text.indexOf("\n");
		while (newline !== -1) {
			hold(newline - start);
			pending.push(text.slice(start, newline));
			const event = line(pending.join(""));
			pending = [];
			if (event !== undefined) yield event;
			start = newline + 1;
			newline = text.indexOf("\n", start);
		}
		if (start < text.length) {
			hold(text.length - start);
			pending.push(text.slice(start));
		}
	};
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			yield* read(decoder.decode(value, { stream: true }));
		}
		yield* read(decoder.decode());
		// The stream may end without the blank line that closes its last event.
		if (pending.length > 0) line(pending.join(""));
		if (data.length > 0) yield data.join("\n");
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

/**
 * How long to wait before attempt `attempt + 1`: what the provider asked for
 * (`retry-after-ms`, then `retry-after` in seconds or as a date), at most a
 * minute; otherwise an exponential backoff with jitter.
 */
function backoff(attempt: number, headers: Headers | undefined): number {
	const ms = Number(headers?.get("retry-after-ms"));
	if (headers?.has("retry-after-ms") && Number.isFinite(ms) && ms >= 0) {
		return Math.min(ms, MAX_RETRY_DELAY);
	}
	const after = headers?.get("retry-after");
	if (after) {
		const seconds = Number(after);
		const wait = Number.isFinite(seconds)
			? seconds * 1000
			: Date.parse(after) - Date.now();
		if (Number.isFinite(wait) && wait >= 0) {
			return Math.min(wait, MAX_RETRY_DELAY);
		}
	}
	const exponential = BASE_RETRY_DELAY * 2 ** attempt;
	return Math.min(exponential * (0.75 + Math.random() * 0.5), 8_000);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function isPolarisError(error: unknown): boolean {
	const code: unknown =
		error instanceof Error ? Reflect.get(error, "code") : undefined;
	return typeof code === "string" && code.startsWith("E_POLARIS_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkCallCount(count: number, provider: string): void {
	if (count > MAX_REPLY_TOOL_CALLS) {
		throw new E_POLARIS_INVALID_RESPONSE([
			provider,
			`the reply calls more than ${MAX_REPLY_TOOL_CALLS} tools`,
		]);
	}
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function first(value: unknown): Record<string, unknown> | undefined {
	const head: unknown = list(value)[0];
	return isRecord(head) ? head : undefined;
}

function isCount(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}
