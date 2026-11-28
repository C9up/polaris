import {
	E_POLARIS_INVALID_CONFIG,
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_INVALID_RESPONSE,
	E_POLARIS_STREAM_INCOMPLETE,
	E_POLARIS_TIMEOUT,
	E_POLARIS_UNSUPPORTED,
} from "./errors.js";
import { scrub } from "./redact.js";
import { boundFetch, untilAborted } from "./transport.js";
import type {
	ChatRequest,
	ChatResponse,
	DriverCall,
	DriverFeatures,
	EmbedRequest,
	EmbedResponse,
	PolarisDriver,
	StreamEvent,
	Transport,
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
}

/** The bounds every call of a client runs under. */
export interface ClientOptions {
	readonly timeout: number;
	readonly maxResponseBytes: number;
	readonly fetch: Transport;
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
		try {
			return await untilAborted(
				this.#driver.chat(request, prepared.call),
				prepared.call.signal,
			);
		} catch (error) {
			throw this.#translate(error, prepared, options);
		}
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
		let finished = false;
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
				if (next.value.type === "done") finished = true;
				yield next.value;
			}
			if (!finished) throw new E_POLARIS_STREAM_INCOMPLETE([driver.provider]);
		} catch (error) {
			throw this.#translate(error, prepared, options);
		} finally {
			if (!finished) stop.abort();
			await iterator?.return?.().catch(() => undefined);
		}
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
		let response: EmbedResponse;
		try {
			response = await untilAborted(
				embed.call(driver, request, prepared.call),
				prepared.call.signal,
			);
		} catch (error) {
			throw this.#translate(error, prepared, options);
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
		return response;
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
