import type { Cost } from "./cost.js";
import { estimateChat, estimateEmbed } from "./cost.js";
import {
	E_POLARIS_INVALID_CONFIG,
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_INVALID_RESPONSE,
	E_POLARIS_STREAM_INCOMPLETE,
	E_POLARIS_TIMEOUT,
	E_POLARIS_UNSUPPORTED,
} from "./errors.js";
import { type ExtractRequest, type ExtractResult, extract } from "./extract.js";
import { addCost, type MeterConfig, openTicket, type Ticket } from "./meter.js";
import { scrub } from "./redact.js";
import { addUsage, NO_USAGE } from "./response.js";
import type { SchemaOutput, StandardSchema } from "./schema.js";
import {
	ClientLeft,
	pipeToSse,
	type SseSink,
	type StreamToResult,
} from "./sse.js";
import { type PolarisTool, runToolCalls, tooManySteps } from "./tools.js";
import { boundFetch, untilAborted } from "./transport.js";
import type {
	ChatRequest,
	ChatResponse,
	DriverCall,
	DriverFeatures,
	EmbedRequest,
	EmbedResponse,
	Message,
	PolarisDriver,
	StreamEvent,
	ToolCallPart,
	Transport,
	Usage,
} from "./types.js";

/** Options for one call. */
export interface CallOptions {
	/** Cancels the call. */
	readonly signal?: AbortSignal;
	/**
	 * A key for this call only (an account's own key), used instead of the
	 * configured one. It never appears in an error polaris raises.
	 */
	readonly apiKey?: string;
	/** Overrides the configured deadline for this call, in ms. */
	readonly timeout?: number;
	/**
	 * The budget scope this call is charged to (`user:42`, `tenant:7`): its
	 * estimated cost is reserved first, and the call refused if the scope's
	 * limit would be passed.
	 */
	readonly scope?: string;
	/** The most this one request may cost, as a decimal string in the pricing currency. */
	readonly maxCost?: string;
}

/** A request whose tools polaris runs itself. */
export type RunRequest = Omit<ChatRequest, "tools"> & {
	readonly tools: readonly PolarisTool[];
};

export interface RunOptions extends CallOptions {
	/** Requests sent at most, the first included. Default 8. */
	readonly maxSteps?: number;
	/**
	 * Told of every failed tool call: invalid input, an unknown tool, a handler
	 * that threw. The model only reads a short message; this gets the error.
	 */
	readonly onToolError?: (error: unknown, call: ToolCallPart) => void;
}

export interface RunResult {
	/** The last reply: the one that did not call tools. */
	readonly response: ChatResponse;
	/** The whole conversation: the request's messages, then every turn of the run. */
	readonly messages: readonly Message[];
	/** Requests sent. */
	readonly steps: number;
	/** Tokens of every request of the run, added up. */
	readonly usage: Usage;
	/** What every request of the run cost, added up, when each one is priced. */
	readonly cost?: Cost;
}

const DEFAULT_MAX_STEPS = 8;

export interface StreamToOptions extends CallOptions {
	/** Put before every event name: `polaris.` sends `polaris.text`… Default none. */
	readonly prefix?: string;
}

export interface ExtractOptions extends CallOptions {
	/** Requests sent again after an answer that failed the schema. Default 1. */
	readonly retries?: number;
}

/** The bounds every call of a client runs under. */
export interface ClientOptions {
	readonly timeout: number;
	readonly maxResponseBytes: number;
	readonly fetch: Transport;
	readonly meter: MeterConfig;
}

/** `setTimeout`'s ceiling: a longer delay fires at once. */
export const MAX_TIMEOUT = 2_147_483_647;
/** Shorter than this, a string is not a key, and redacting it would garble every message. */
const MIN_KEY_LENGTH = 8;

/** Whether `value` is a usable deadline in ms. */
export function isTimeout(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value > 0 &&
		value <= MAX_TIMEOUT
	);
}

interface PreparedCall {
	readonly call: DriverCall;
	readonly deadline: AbortSignal;
	readonly timeout: number;
}

/**
 * One configured provider: what `polaris.use(name)` returns.
 *
 * Everything a request asks for is checked against what the driver declares
 * before anything is sent, so an unsupported feature fails the same way on
 * every provider. Every call runs under a deadline and a response size bound,
 * and an error that mentions the call's own key is replaced before it leaves.
 */
export class PolarisClient {
	readonly #name: string;
	readonly #driver: PolarisDriver;
	readonly #options: ClientOptions;

	constructor(name: string, driver: PolarisDriver, options: ClientOptions) {
		this.#name = name;
		this.#driver = driver;
		this.#options = options;
	}

	/** The name this provider has in the config. */
	get name(): string {
		return this.#name;
	}

	/** The provider behind it, as its driver names itself. */
	get provider(): string {
		return this.#driver.provider;
	}

	get features(): DriverFeatures & {
		readonly streaming: boolean;
		readonly embeddings: boolean;
	} {
		return {
			...this.#driver.features,
			streaming: this.#driver.stream !== undefined,
			embeddings: this.#driver.embed !== undefined,
		};
	}

	/** Send a request and wait for the whole reply. */
	async chat(
		request: ChatRequest,
		options: CallOptions = {},
	): Promise<ChatResponse> {
		this.#checkChat(request);
		const prepared = this.#prepare(options, undefined);
		const ticket = await this.#openChat("chat", request, options, false);
		let response: ChatResponse;
		try {
			response = await untilAborted(
				this.#driver.chat(request, prepared.call),
				prepared.call.signal,
			);
		} catch (error) {
			const translated = this.#translate(error, prepared, options);
			await ticket.fail(translated, {
				cancelled: options.signal?.aborted === true,
				spent: false,
			});
			throw translated;
		}
		return this.#priced(response, ticket);
	}

	/**
	 * Send a request and read the reply as it is written. The stream ends with
	 * one `done` event holding the whole response. Leaving the loop early
	 * cancels the provider request.
	 */
	async *stream(
		request: ChatRequest,
		options: CallOptions = {},
	): AsyncGenerator<StreamEvent, void, undefined> {
		this.#checkChat(request);
		const driver = this.#driver;
		const open = driver.stream;
		if (open === undefined) {
			throw new E_POLARIS_UNSUPPORTED([driver.provider, "streaming"]);
		}

		const stop = new AbortController();
		const prepared = this.#prepare(options, stop.signal);
		const ticket = await this.#openChat("stream", request, options, true);
		let finished = false;
		let started = false;
		let settled = false;
		let iterator: AsyncIterator<StreamEvent> | undefined;
		try {
			iterator = open
				.call(driver, request, prepared.call)
				[Symbol.asyncIterator]();
			while (true) {
				const next = await untilAborted(iterator.next(), prepared.call.signal);
				if (next.done) break;
				if (finished) {
					throw new E_POLARIS_INVALID_RESPONSE([
						driver.provider,
						"an event came after the final `done`",
					]);
				}
				started = true;
				if (next.value.type === "done") {
					finished = true;
					settled = true;
					yield {
						type: "done",
						response: await this.#priced(next.value.response, ticket),
					};
					continue;
				}
				yield next.value;
			}
			if (!finished) throw new E_POLARIS_STREAM_INCOMPLETE([driver.provider]);
		} catch (error) {
			const translated = this.#translate(error, prepared, options);
			settled = true;
			await ticket.fail(translated, {
				cancelled: options.signal?.aborted === true,
				spent: started,
			});
			throw translated;
		} finally {
			if (!finished) stop.abort();
			// A consumer that left early: the provider was asked, and may bill it.
			if (!settled) {
				await ticket.fail(new ClientLeft(), {
					cancelled: true,
					spent: started,
				});
			}
			await iterator?.return?.().catch(() => undefined);
		}
	}

	/**
	 * Send a request and run the tools the model calls, until it answers
	 * without calling one. Each turn's calls run at once and are answered in
	 * one message. Input that fails a tool's schema goes back to the model as
	 * an error it can correct. A reply cut at the output limit or refused is
	 * returned as it is: its tool calls may be incomplete.
	 */
	async run(request: RunRequest, options: RunOptions = {}): Promise<RunResult> {
		const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
		if (!isCount(maxSteps)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"`maxSteps` must be a positive integer",
			]);
		}
		const tools = new Map(request.tools.map((tool) => [tool.name, tool]));
		const definitions = request.tools.map((tool) => tool.definition);
		const signal = options.signal ?? new AbortController().signal;
		const messages: Message[] = [...request.messages];
		let usage: Usage = NO_USAGE;
		let cost: Cost | undefined;
		let priced = true;

		for (let step = 1; step <= maxSteps; step++) {
			// A copy per request: the history grows after it is sent, and what a
			// request carried must stay what it was (a log, a driver keeping it).
			const response = await this.chat(
				{ ...request, messages: [...messages], tools: definitions },
				options,
			);
			usage = addUsage(usage, response.usage);
			cost = addCost(cost, response.cost);
			priced = priced && response.cost !== undefined;
			messages.push(response.message);

			// A paused turn goes back as it is, and the provider carries on.
			if (response.stopReason === "pause") continue;
			if (
				response.stopReason !== "tool_use" ||
				response.toolCalls.length === 0
			) {
				return {
					response,
					messages,
					steps: step,
					usage,
					...(priced && cost !== undefined ? { cost } : {}),
				};
			}
			messages.push({
				role: "user",
				content: await runToolCalls(
					response.toolCalls,
					tools,
					signal,
					options.onToolError,
				),
			});
		}
		throw tooManySteps(maxSteps);
	}

	/**
	 * Ask for one value matching `schema`, and get it typed and validated.
	 * The provider's structured-output mode is used when it has one, a tool
	 * otherwise. An answer that fails the schema goes back to the model with
	 * the schema's issues, `retries` times at most, then raises
	 * `E_POLARIS_INVALID_OUTPUT`.
	 */
	async extract<S extends StandardSchema>(
		request: ExtractRequest<S>,
		options: ExtractOptions = {},
	): Promise<ExtractResult<SchemaOutput<S>>> {
		const retries = options.retries ?? 1;
		if (!(Number.isInteger(retries) && retries >= 0)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"`retries` must be an integer, 0 or more",
			]);
		}
		return extract(
			request,
			retries,
			{ ...this.#driver.features, provider: this.#driver.provider },
			(chat) => this.chat(chat, options),
		);
	}

	/**
	 * Stream a reply to the browser over an SSE stream, `ctx.response.sse()`
	 * in a ream route. Each event goes out named `text`, `reasoning`,
	 * `tool_call`, then `done`, and the stream is ended. When the client
	 * leaves, the provider request is cancelled. A failure sends an `error`
	 * event carrying only its polaris code. It never rejects: the outcome is
	 * in the result.
	 *
	 * In a ream route, do not await it: ream starts sending the response once
	 * the handler has returned, so an awaited stream would reach the client
	 * all at once at the end.
	 *
	 *   router.post('/chat', async ({ response }) => {
	 *     const sse = await response.sse()
	 *     void polaris.use('claude').streamTo(sse, { messages }).then(logOutcome)
	 *   })
	 */
	async streamTo(
		sink: SseSink,
		request: ChatRequest,
		options: StreamToOptions = {},
	): Promise<StreamToResult> {
		const leave = new AbortController();
		sink.onClose(() => {
			if (!leave.signal.aborted) leave.abort(new ClientLeft());
		});
		const signal = options.signal
			? AbortSignal.any([options.signal, leave.signal])
			: leave.signal;
		return pipeToSse(
			this.stream(request, { ...options, signal }),
			sink,
			leave,
			options.prefix ?? "",
		);
	}

	/** Turn texts into vectors, one per input, in input order. */
	async embed(
		request: EmbedRequest,
		options: CallOptions = {},
	): Promise<EmbedResponse> {
		const driver = this.#driver;
		const embed = driver.embed;
		if (embed === undefined) {
			throw new E_POLARIS_UNSUPPORTED([driver.provider, "embeddings"]);
		}
		if (request.inputs.length === 0) {
			throw new E_POLARIS_INVALID_REQUEST(["`inputs` is empty"]);
		}
		if (request.dimensions !== undefined && !isCount(request.dimensions)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"`dimensions` must be a positive integer",
			]);
		}

		const prepared = this.#prepare(options, undefined);
		const ticket = await openTicket(this.#options.meter, {
			operation: "embed",
			provider: driver.provider,
			request,
			model: request.model ?? driver.defaults?.embeddingModel,
			estimate: (price) => estimateEmbed(price, request),
			...(options.scope !== undefined ? { scope: options.scope } : {}),
			...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
		});
		let response: EmbedResponse;
		try {
			response = await untilAborted(
				embed.call(driver, request, prepared.call),
				prepared.call.signal,
			);
		} catch (error) {
			const translated = this.#translate(error, prepared, options);
			await ticket.fail(translated, {
				cancelled: options.signal?.aborted === true,
				spent: false,
			});
			throw translated;
		}

		if (response.vectors.length !== request.inputs.length) {
			throw new E_POLARIS_INVALID_RESPONSE([
				driver.provider,
				`${response.vectors.length} vectors for ${request.inputs.length} inputs`,
			]);
		}
		if (
			!isCount(response.dimensions) ||
			response.vectors.some((vector) => vector.length !== response.dimensions)
		) {
			throw new E_POLARIS_INVALID_RESPONSE([
				driver.provider,
				`vectors do not all have the announced ${response.dimensions} dimensions`,
			]);
		}
		const cost = await ticket.finish({
			model: response.model,
			usage: { ...NO_USAGE, inputTokens: response.usage.inputTokens },
			response,
		});
		return cost !== undefined ? { ...response, cost } : response;
	}

	/** Open the meter of a chat request: price it, check its budget, reserve. */
	#openChat(
		operation: "chat" | "stream",
		request: ChatRequest,
		options: CallOptions,
		streaming: boolean,
	): Promise<Ticket> {
		const defaults = this.#driver.defaults;
		const maxTokens =
			request.maxTokens ??
			(streaming ? defaults?.streamMaxTokens : defaults?.maxTokens);
		return openTicket(this.#options.meter, {
			operation,
			provider: this.#driver.provider,
			request,
			model: request.model ?? defaults?.model,
			estimate: (price) => {
				if (maxTokens === undefined) {
					throw new E_POLARIS_INVALID_REQUEST([
						"a budget applies: set `maxTokens`, the provider declares no default",
					]);
				}
				return estimateChat(price, request, maxTokens);
			},
			...(options.scope !== undefined ? { scope: options.scope } : {}),
			...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
		});
	}

	/** Close the meter of an answered chat request, and put its cost on it. */
	async #priced(response: ChatResponse, ticket: Ticket): Promise<ChatResponse> {
		const cost = await ticket.finish({
			model: response.model,
			usage: response.usage,
			responseId: response.id,
			stopReason: response.stopReason,
			response,
		});
		return cost !== undefined ? { ...response, cost } : response;
	}

	#checkChat(request: ChatRequest): void {
		const provider = this.#driver.provider;
		const features = this.#driver.features;
		if (request.messages.length === 0) {
			throw new E_POLARIS_INVALID_REQUEST(["`messages` is empty"]);
		}
		if (request.maxTokens !== undefined && !isCount(request.maxTokens)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"`maxTokens` must be a positive integer",
			]);
		}
		const tools = request.tools ?? [];
		if (tools.length > 0) {
			if (!features.tools) {
				throw new E_POLARIS_UNSUPPORTED([provider, "tool calls"]);
			}
			const names = new Set<string>();
			for (const tool of tools) {
				if (names.has(tool.name)) {
					throw new E_POLARIS_INVALID_REQUEST([
						`two tools are named '${tool.name}'`,
					]);
				}
				names.add(tool.name);
			}
		}
		if (request.output !== undefined && !features.structuredOutput) {
			throw new E_POLARIS_UNSUPPORTED([provider, "structured output"]);
		}
		if (!features.images && sendsImages(request)) {
			throw new E_POLARIS_UNSUPPORTED([provider, "images"]);
		}
	}

	#prepare(options: CallOptions, stop: AbortSignal | undefined): PreparedCall {
		const timeout = options.timeout ?? this.#options.timeout;
		if (!isTimeout(timeout)) {
			throw new E_POLARIS_INVALID_CONFIG([
				`timeout must be a positive integer of ms, at most ${MAX_TIMEOUT}`,
			]);
		}
		const apiKey = options.apiKey;
		if (
			apiKey !== undefined &&
			(apiKey.length < MIN_KEY_LENGTH || apiKey.trim() !== apiKey)
		) {
			throw new E_POLARIS_INVALID_REQUEST([
				`\`apiKey\` must be at least ${MIN_KEY_LENGTH} characters, without surrounding spaces`,
			]);
		}
		if (options.signal?.aborted) throw options.signal.reason;

		const deadline = AbortSignal.timeout(timeout);
		const signals = [deadline];
		if (options.signal) signals.push(options.signal);
		if (stop) signals.push(stop);
		const signal = AbortSignal.any(signals);
		return {
			deadline,
			timeout,
			call: {
				signal,
				apiKey,
				fetch: boundFetch(
					this.#options.fetch,
					signal,
					this.#options.maxResponseBytes,
				),
			},
		};
	}

	/** The error a failed call raises. */
	#translate(
		error: unknown,
		prepared: PreparedCall,
		options: CallOptions,
	): unknown {
		if (options.signal?.aborted) return options.signal.reason;
		if (prepared.deadline.aborted)
			return new E_POLARIS_TIMEOUT([prepared.timeout]);
		return scrub(error, this.#driver.provider, [prepared.call.apiKey]);
	}
}

function isCount(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}

function sendsImages(request: ChatRequest): boolean {
	return request.messages.some(
		(message) =>
			message.role === "user" &&
			typeof message.content !== "string" &&
			message.content.some((part) => part.type === "image"),
	);
}
