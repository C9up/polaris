import { memoryBudgetStore } from "./budget.js";
import { checkPricing } from "./cost.js";
import {
	E_POLARIS_INVALID_CONFIG,
	E_POLARIS_NO_DEFAULT_PROVIDER,
	E_POLARIS_UNKNOWN_PROVIDER,
} from "./errors.js";
import type { ExtractRequest, ExtractResult } from "./extract.js";
import {
	type CallOptions,
	type ClientOptions,
	type ExtractOptions,
	isTimeout,
	MAX_TIMEOUT,
	PolarisClient,
	type RunEvent,
	type RunOptions,
	type RunRequest,
	type RunResult,
	type StreamToOptions,
} from "./PolarisClient.js";
import type { SchemaOutput, StandardSchema } from "./schema.js";
import type { SseSink, StreamRunToResult, StreamToResult } from "./sse.js";
import { type FakeOptions, FakeProvider } from "./testing/FakeProvider.js";
import type {
	ChatRequest,
	ChatResponse,
	EmbedRequest,
	EmbedResponse,
	PolarisConfig,
	PolarisDriver,
	ProviderFactory,
	ProvidersList,
	StreamEvent,
} from "./types.js";

const DEFAULT_TIMEOUT = 600_000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * Declare the providers an application talks to.
 *
 *   const polarisConfig = defineConfig({
 *     default: 'claude',
 *     providers: {
 *       claude: providers.anthropic({ apiKey: env.get('ANTHROPIC_API_KEY'), model: 'claude-opus-5-5' }),
 *     },
 *   })
 *   export default polarisConfig
 *
 *   declare module '@c9up/polaris/types' {
 *     interface ProvidersList extends InferProviders<typeof polarisConfig> {}
 *   }
 *
 * The shape is @adonisjs/mail's (`default`, named entries built by helpers,
 * a list interface the application augments). Adonis has no LLM package.
 *
 * NAMED DEVIATION: it returns the config itself, where @adonisjs/mail wraps it
 * in a `ConfigProvider` resolved at boot. A provider factory needs nothing
 * from the application, and the other packages of this cohort (rover, nova)
 * return plain config the same way.
 */
export function defineConfig<
	KnownProviders extends Record<string, ProviderFactory>,
>(config: PolarisConfig<KnownProviders>): PolarisConfig<KnownProviders> {
	return config;
}

/**
 * The providers the application declared in {@link ProvidersList}, as an
 * object type `Polaris` can take. A mapped type, because an interface carries
 * no index signature and is never assignable to a `Record`.
 */
export type DeclaredProviders = {
	[K in keyof ProvidersList & string]: Extract<
		ProvidersList[K],
		ProviderFactory
	>;
};

/** The manager `@c9up/polaris/services/main` and the container hand out. */
export type PolarisService = Polaris<DeclaredProviders>;

/**
 * The provider manager: builds each declared provider the first time it is
 * used and keeps it for the life of the process.
 */
export class Polaris<KnownProviders extends Record<string, ProviderFactory>> {
	readonly #providers: Record<string, ProviderFactory>;
	readonly #default: string | undefined;
	readonly #options: ClientOptions;
	readonly #clients = new Map<string, PolarisClient>();
	#fake:
		| {
				readonly provider: FakeProvider;
				readonly clients: Map<string, PolarisClient>;
		  }
		| undefined;

	constructor(config: PolarisConfig<KnownProviders>) {
		const providers: Record<string, ProviderFactory> = config.providers;
		const declared = Object.keys(providers);
		if (declared.length === 0) {
			throw new E_POLARIS_INVALID_CONFIG(["`providers` declares none"]);
		}
		for (const name of declared) {
			if (typeof providers[name] !== "function") {
				throw new E_POLARIS_INVALID_CONFIG([
					`providers.${name} is not a provider factory`,
				]);
			}
		}
		if (
			config.default !== undefined &&
			!Object.hasOwn(providers, config.default)
		) {
			throw new E_POLARIS_INVALID_CONFIG([
				`default names '${config.default}', which is not in providers (${declared.join(", ")})`,
			]);
		}

		const timeout = config.timeout ?? DEFAULT_TIMEOUT;
		if (!isTimeout(timeout)) {
			throw new E_POLARIS_INVALID_CONFIG([
				`timeout must be a positive integer of ms, at most ${MAX_TIMEOUT}`,
			]);
		}
		const maxResponseBytes =
			config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
		if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
			throw new E_POLARIS_INVALID_CONFIG([
				"maxResponseBytes must be a positive integer",
			]);
		}
		if (config.fetch !== undefined && typeof config.fetch !== "function") {
			throw new E_POLARIS_INVALID_CONFIG(["fetch must be a function"]);
		}

		if (config.pricing !== undefined) checkPricing(config.pricing);
		if (config.budget !== undefined && config.pricing === undefined) {
			throw new E_POLARIS_INVALID_CONFIG([
				"a `budget` needs a `pricing` table to know what requests cost",
			]);
		}
		const period: unknown = config.budget?.period;
		if (period !== undefined && period !== "day" && period !== "month") {
			throw new E_POLARIS_INVALID_CONFIG([
				"budget.period must be 'day' or 'month'",
			]);
		}

		this.#providers = providers;
		this.#default = config.default;
		this.#options = {
			timeout,
			maxResponseBytes,
			fetch: config.fetch ?? ((input, init) => fetch(input, init)),
			meter: {
				...(config.pricing !== undefined ? { pricing: config.pricing } : {}),
				...(config.budget !== undefined
					? {
							// One store for every provider of this manager: a scope's spend
							// is its spend, whichever provider it went to.
							budget: {
								...config.budget,
								store: config.budget.store ?? memoryBudgetStore(),
							},
						}
					: {}),
				...(config.log !== undefined ? { log: config.log } : {}),
			},
		};
	}

	/**
	 * The provider declared under `name`, or the `default` one. Built on first
	 * use, then the same instance every time.
	 */
	use<K extends keyof KnownProviders & string>(name?: K): PolarisClient {
		const selected: string | undefined = name ?? this.#default;
		if (selected === undefined) throw new E_POLARIS_NO_DEFAULT_PROVIDER();

		const factory = Object.hasOwn(this.#providers, selected)
			? this.#providers[selected]
			: undefined;
		if (factory === undefined) {
			throw new E_POLARIS_UNKNOWN_PROVIDER([
				selected,
				`Declared: ${Object.keys(this.#providers).join(", ")}.`,
			]);
		}

		const fake = this.#fake;
		if (fake !== undefined) {
			const faked =
				fake.clients.get(selected) ??
				new PolarisClient(
					selected,
					fake.provider.driver(selected),
					this.#options,
				);
			fake.clients.set(selected, faked);
			return faked;
		}

		const cached = this.#clients.get(selected);
		if (cached) return cached;
		const driver: unknown = factory();
		if (!isDriver(driver)) {
			throw new E_POLARIS_INVALID_CONFIG([
				`providers.${selected} did not build a driver (provider, features and chat() are required)`,
			]);
		}
		const client = new PolarisClient(selected, driver, this.#options);
		this.#clients.set(selected, client);
		return client;
	}

	/**
	 * Answer every request from a script instead of the providers, until
	 * `restore()`: for tests. Prices, budgets and the log apply as usual.
	 *
	 *   const fake = polaris.fake()
	 *   fake.reply('Bonjour')
	 */
	fake(options?: FakeOptions): FakeProvider {
		const provider = new FakeProvider(options);
		this.#fake = { provider, clients: new Map() };
		return provider;
	}

	/** Back to the real providers after `fake()`. */
	restore(): void {
		this.#fake = undefined;
	}

	/** `use().chat()`: the default provider. */
	chat(request: ChatRequest, options?: CallOptions): Promise<ChatResponse> {
		return this.use().chat(request, options);
	}

	/** `use().stream()`: the default provider. */
	stream(
		request: ChatRequest,
		options?: CallOptions,
	): AsyncGenerator<StreamEvent, void, undefined> {
		return this.use().stream(request, options);
	}

	/** `use().run()`: the default provider. */
	run(request: RunRequest, options?: RunOptions): Promise<RunResult> {
		return this.use().run(request, options);
	}

	/** `use().streamRun()`: the default provider. */
	streamRun(
		request: RunRequest,
		options?: RunOptions,
	): AsyncGenerator<RunEvent, void, undefined> {
		return this.use().streamRun(request, options);
	}

	/** `use().streamRunTo()`: the default provider. */
	streamRunTo(
		sink: SseSink,
		request: RunRequest,
		options?: RunOptions & StreamToOptions,
	): Promise<StreamRunToResult> {
		return this.use().streamRunTo(sink, request, options);
	}

	/** `use().streamTo()`: the default provider. */
	streamTo(
		sink: SseSink,
		request: ChatRequest,
		options?: StreamToOptions,
	): Promise<StreamToResult> {
		return this.use().streamTo(sink, request, options);
	}

	/** `use().extract()`: the default provider. */
	extract<S extends StandardSchema>(
		request: ExtractRequest<S>,
		options?: ExtractOptions,
	): Promise<ExtractResult<SchemaOutput<S>>> {
		return this.use().extract(request, options);
	}

	/** `use().embed()`: the default provider. */
	embed(request: EmbedRequest, options?: CallOptions): Promise<EmbedResponse> {
		return this.use().embed(request, options);
	}
}

function isDriver(value: unknown): value is PolarisDriver {
	if (typeof value !== "object" || value === null) return false;
	const features: unknown = Reflect.get(value, "features");
	return (
		typeof Reflect.get(value, "provider") === "string" &&
		typeof Reflect.get(value, "chat") === "function" &&
		typeof features === "object" &&
		features !== null
	);
}
