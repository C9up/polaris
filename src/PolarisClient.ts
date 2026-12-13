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
import { addUsage, isTokenCount, isUsage, NO_USAGE } from "./response.js";
import type { SchemaOutput, StandardSchema } from "./schema.js";
import { serverSecrets, serverToolsProblem } from "./server-tools.js";
import {
	ClientLeft,
	encodeRunEvent,
	encodeStreamEvent,
	pipeToSse,
	type SseSink,
	type StreamRunToResult,
	type StreamToResult,
} from "./sse.js";
import {
	checkToolCalls,
	type PolarisTool,
	RunTools,
	runToolCall,
	runToolCalls,
	tooManySteps,
} from "./tools.js";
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
	ToolResultPart,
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
	/**
	 * Tools sent from the first request but not callable until a tool of the
	 * run adds them (`context.addTools`): the tools sent never change, so a
	 * cached prefix stays valid. A call to one before then is answered with a
	 * tool error.
	 */
	readonly inactiveTools?: readonly PolarisTool[];
};

export interface RunOptions extends CallOptions {
	/** Requests sent at most, the first included. Default 8. */
	readonly maxSteps?: number;
	/**
	 * Tool calls one reply may make. A reply with more is refused with
	 * `E_POLARIS_TOO_MANY_TOOL_CALLS` and none of its calls runs. Default 32.
	 */
	readonly maxToolCalls?: number;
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
	/** A request of the run reported no usage, or usage that cannot be right. */
	readonly usageUnknown?: boolean;
	/** What every request of the run cost, added up, when each one is priced. */
	readonly cost?: Cost;
}

/**
 * What a streamed run yields: the events of every step as `stream()` gives
 * them, but its `done`; one `tool_result` per tool call answered, as soon as
 * it is; then one `done` holding what `run()` returns.
 */
export type RunEvent =
	| Exclude<StreamEvent, { readonly type: "done" }>
	| {
			readonly type: "tool_result";
			readonly call: ToolCallPart;
			readonly result: ToolResultPart;
	  }
	| { readonly type: "done"; readonly result: RunResult };

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_TOOL_CALLS = 32;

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
/** The shortest per-call `apiKey` accepted. */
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
	/** What the driver declared it sent for this call (`declareSecret`). */
	readonly secrets: ReadonlySet<string>;
	readonly deadline: AbortSignal;
	readonly timeout: number;
}

/**
 * One configured provider: what `polaris.use(name)` returns.
 *
 * Everything a request asks for is checked against what the driver declares
 * before anything is sent, so an unsupported feature fails the same way on
 * every provider. Every call runs under a deadline and a response size bound,
 * and an error that mentions a key the call sent (its own, the configured one,
 * a credential header) is replaced before it leaves.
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
			const translated = this.#translate(error, prepared, options, request);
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
			const translated = this.#translate(error, prepared, options, request);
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
		const { maxSteps, maxToolCalls } = limitsOf(options);
		const tally = new RunTally(request);
		const tools = tally.tools;
		const signal = options.signal ?? new AbortController().signal;

		for (let step = 1; step <= maxSteps; step++) {
			const response = await this.chat(tally.nextRequest(), options);
			const calls = tally.add(response);
			if (calls === "pause") continue;
			if (calls.length === 0) return tally.result(response, step);
			checkToolCalls(calls, maxToolCalls);
			tally.answer(
				await runToolCalls(calls, tools, signal, options.onToolError),
			);
		}
		throw tooManySteps(maxSteps);
	}

	/**
	 * `run()`, streamed: each step's reply is read as it is written, and each
	 * tool result is announced as soon as it is known. The last event is a
	 * `done` holding what `run()` returns. Leaving the loop early cancels the
	 * provider request in flight and aborts the signal handed to the tools
	 * still running.
	 */
	async *streamRun(
		request: RunRequest,
		options: RunOptions = {},
	): AsyncGenerator<RunEvent, void, undefined> {
		const { maxSteps, maxToolCalls } = limitsOf(options);
		const tally = new RunTally(request);
		const tools = tally.tools;
		const stop = new AbortController();
		const signal = options.signal
			? AbortSignal.any([options.signal, stop.signal])
			: stop.signal;
		const stepOptions: RunOptions = { ...options, signal };

		try {
			for (let step = 1; step <= maxSteps; step++) {
				let response: ChatResponse | undefined;
				for await (const event of this.stream(
					tally.nextRequest(),
					stepOptions,
				)) {
					if (event.type === "done") response = event.response;
					else yield event;
				}
				// `stream()` ends with its `done` or throws.
				if (response === undefined) {
					throw new E_POLARIS_STREAM_INCOMPLETE([this.#driver.provider]);
				}
				const calls = tally.add(response);
				if (calls === "pause") continue;
				if (calls.length === 0) {
					yield { type: "done", result: tally.result(response, step) };
					return;
				}
				checkToolCalls(calls, maxToolCalls);

				// Each result is announced as soon as its tool is done; they go
				// back to the model in the order of the calls.
				const results: ToolResultPart[] = [];
				const running = new Map(
					calls.map((call, index) => [
						index,
						runToolCall(call, tools, signal, options.onToolError).then(
							(result) => ({ index, result }),
						),
					]),
				);
				while (running.size > 0) {
					const { index, result } = await untilAborted(
						Promise.race(running.values()),
						signal,
					);
					running.delete(index);
					results[index] = result;
					// `index` comes from `calls`, so the call is there.
					const call = calls[index] as ToolCallPart;
					yield { type: "tool_result", call, result };
				}
				tally.answer(results);
			}
			throw tooManySteps(maxSteps);
		} finally {
			// A consumer that left early, a failure: no tool keeps running for nobody.
			stop.abort();
		}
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
			encodeStreamEvent,
		);
	}

	/**
	 * `streamRun()` to the browser over an SSE stream, as `streamTo()` does
	 * for one reply. The events are `text`, `reasoning`, `tool_call`,
	 * `tool_result` (the call's id and name, and whether it failed: the result
	 * itself stays on the server), then `done` with the run's steps and
	 * tokens. When the client leaves, the provider request in flight is
	 * cancelled and the running tools' signal aborted. A failure sends an
	 * `error` event carrying only its polaris code. It never rejects.
	 */
	async streamRunTo(
		sink: SseSink,
		request: RunRequest,
		options: RunOptions & StreamToOptions = {},
	): Promise<StreamRunToResult> {
		const leave = new AbortController();
		sink.onClose(() => {
			if (!leave.signal.aborted) leave.abort(new ClientLeft());
		});
		const signal = options.signal
			? AbortSignal.any([options.signal, leave.signal])
			: leave.signal;
		return pipeToSse(
			this.streamRun(request, { ...options, signal }),
			sink,
			leave,
			options.prefix ?? "",
			encodeRunEvent,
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
			usageKnown:
				response.usageUnknown !== true &&
				isTokenCount(response.usage.inputTokens),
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
			// A driver may build its response by hand: its counts are checked here too.
			usageKnown: response.usageUnknown !== true && isUsage(response.usage),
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
		if (request.server !== undefined) {
			if (features.serverTools !== true) {
				throw new E_POLARIS_UNSUPPORTED([
					provider,
					"server-side tools (`server`: code execution, skills, MCP servers)",
				]);
			}
			const problem = serverToolsProblem(request.server);
			if (problem !== undefined) {
				throw new E_POLARIS_INVALID_REQUEST([problem]);
			}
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
		const secrets = new Set<string>();
		return {
			deadline,
			timeout,
			secrets,
			call: {
				signal,
				apiKey,
				declareSecret: (secret) => {
					if (typeof secret === "string" && secret !== "") secrets.add(secret);
				},
				fetch: boundFetch(
					this.#options.fetch,
					signal,
					this.#options.maxResponseBytes,
					this.#driver.provider,
				),
			},
		};
	}

	/** The error a failed call raises. */
	#translate(
		error: unknown,
		prepared: PreparedCall,
		options: CallOptions,
		request?: ChatRequest,
	): unknown {
		if (options.signal?.aborted) return options.signal.reason;
		if (prepared.deadline.aborted)
			return new E_POLARIS_TIMEOUT([prepared.timeout]);
		// Every declared secret, however short: a header value has no minimum
		// length, and a garbled message costs less than a leaked credential.
		return scrub(error, this.#driver.provider, [
			prepared.call.apiKey,
			...(this.#driver.secrets ?? []),
			...prepared.secrets,
			...serverSecrets(request?.server),
		]);
	}
}

/** The bounds of a run, checked. */
function limitsOf(options: RunOptions): {
	maxSteps: number;
	maxToolCalls: number;
} {
	const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
	if (!isCount(maxSteps)) {
		throw new E_POLARIS_INVALID_REQUEST([
			"`maxSteps` must be a positive integer",
		]);
	}
	const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
	if (!isCount(maxToolCalls)) {
		throw new E_POLARIS_INVALID_REQUEST([
			"`maxToolCalls` must be a positive integer",
		]);
	}
	return { maxSteps, maxToolCalls };
}

/** What a run has said and spent so far. */
class RunTally {
	#request: ChatRequest;
	/** The run's tools, which its handlers may add to. */
	readonly tools: RunTools;
	readonly #messages: Message[];
	#usage: Usage = NO_USAGE;
	#cost: Cost | undefined;
	#priced = true;
	#usageUnknown = false;

	constructor(request: RunRequest) {
		const { tools, inactiveTools, ...rest } = request;
		this.#request = rest;
		this.tools = new RunTools(tools, inactiveTools);
		this.#messages = [...request.messages];
	}

	/**
	 * The next step's request. A copy of the history: it grows after it is
	 * sent, and what a request carried must stay what it was (a log, a driver
	 * keeping it).
	 */
	nextRequest(): ChatRequest {
		return {
			...this.#request,
			messages: [...this.#messages],
			tools: this.tools.definitions(),
		};
	}

	/**
	 * Count a reply in, and say what comes next: `pause` when the provider
	 * paused its turn (it goes back as it is), the tool calls to answer, or
	 * none when the run is over. A reply cut at the output limit or refused
	 * ends the run: its calls may be incomplete.
	 */
	add(response: ChatResponse): readonly ToolCallPart[] | "pause" {
		this.#usage = addUsage(this.#usage, response.usage);
		this.#cost = addCost(this.#cost, response.cost);
		this.#priced = this.#priced && response.cost !== undefined;
		this.#usageUnknown ||= response.usageUnknown === true;
		this.#messages.push(response.message);
		// The next step works in the same container: the files the reply made
		// are there, and a paused turn resumes where it was. Skills from the
		// driver's config make one too, so it is carried with no `server` set.
		if (response.container !== undefined) {
			this.#request = {
				...this.#request,
				server: { ...this.#request.server, container: response.container.id },
			};
		}
		if (response.stopReason === "pause") return "pause";
		return response.stopReason === "tool_use" ? response.toolCalls : [];
	}

	/** Put the tools' answers in the history, in one message. */
	answer(results: readonly ToolResultPart[]): void {
		this.tools.commit();
		this.#messages.push({ role: "user", content: [...results] });
	}

	result(response: ChatResponse, steps: number): RunResult {
		const cost = this.#cost;
		return {
			response,
			messages: this.#messages,
			steps,
			usage: this.#usage,
			...(this.#usageUnknown ? { usageUnknown: true } : {}),
			...(this.#priced && cost !== undefined ? { cost } : {}),
		};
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
