/**
 * The shapes polaris speaks: one message model, one request, one response and
 * one stream for every provider, and the contract a provider driver fills.
 *
 * Also the module an application augments to type `polaris.use(name)`:
 *
 *   declare module '@c9up/polaris/types' {
 *     interface ProvidersList extends InferProviders<typeof polarisConfig> {}
 *   }
 */

import type { BudgetConfig } from "./budget.js";
import type { CatalogConfig } from "./catalog/discover.js";
import type { Cost, Pricing } from "./cost.js";
import type { ExchangeLog } from "./log.js";

/** A JSON Schema object, as providers take it for tools and structured output. */
export type JsonSchema = { readonly [key: string]: unknown };

/**
 * The block a part was read from, as its provider sent it.
 *
 * A driver sends a part whose origin is its own provider back as this block,
 * untouched: a provider may require the history it receives to be exactly what
 * it returned (Claude ties its reasoning blocks to the conversation), and a
 * neutral rewrite would drop what polaris does not model (a signature,
 * citations). A driver for another provider ignores the origin and uses the
 * neutral fields.
 */
export interface Origin {
	readonly provider: string;
	readonly block: unknown;
}

/** Plain text, from either side of the conversation. */
export interface TextPart {
	readonly type: "text";
	readonly text: string;
	readonly origin?: Origin;
}

/** An image sent by the user, base64-encoded. */
export interface ImagePart {
	readonly type: "image";
	readonly mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
	/** The image bytes, base64-encoded, without a `data:` prefix. */
	readonly data: string;
}

/**
 * The model's reasoning, when the provider returns it. Its text may be empty
 * (hidden or encrypted reasoning). Only the provider in `origin` can take it
 * back; a driver for another provider leaves it out of what it sends.
 */
export interface ReasoningPart {
	readonly type: "reasoning";
	readonly text: string;
	readonly origin?: Origin;
}

/** A tool the model asks the application to run. */
export interface ToolCallPart {
	readonly type: "tool_call";
	readonly id: string;
	readonly name: string;
	/** The arguments as the model wrote them, parsed from JSON, not yet validated. */
	readonly input: unknown;
	readonly origin?: Origin;
}

/**
 * A block with no neutral equivalent (a server-side tool's result, a
 * compaction summary), kept so the conversation can go back to its provider
 * unchanged. Other providers leave it out.
 */
export interface ProviderPart {
	readonly type: "provider";
	readonly origin: Origin;
}

/** The answer to a {@link ToolCallPart}, sent back by the user side. */
export interface ToolResultPart {
	readonly type: "tool_result";
	readonly toolCallId: string;
	readonly content: string;
	readonly isError?: boolean;
}

export type UserPart = TextPart | ImagePart | ToolResultPart;
export type AssistantPart =
	| TextPart
	| ReasoningPart
	| ToolCallPart
	| ProviderPart;
export type ContentPart = UserPart | AssistantPart;

export interface UserMessage {
	readonly role: "user";
	readonly content: string | readonly UserPart[];
}

export interface AssistantMessage {
	readonly role: "assistant";
	readonly content: string | readonly AssistantPart[];
}

export type Message = UserMessage | AssistantMessage;

/** A tool the model may call. */
export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: JsonSchema;
}

/** Ask for a reply that is one JSON value matching `schema`. */
export interface OutputFormat {
	readonly name: string;
	readonly schema: JsonSchema;
	readonly description?: string;
}

/** How hard the model works on a reply, for providers that let you choose. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ChatRequest {
	/** Overrides the provider's configured model for this request. */
	readonly model?: string;
	readonly system?: string;
	readonly messages: readonly Message[];
	readonly maxTokens?: number;
	readonly tools?: readonly ToolDefinition[];
	/**
	 * `auto` lets the model decide; `none` forbids tool calls. There is no
	 * "force this tool": the current Claude models refuse it, and structured
	 * output covers what forcing was used for.
	 */
	readonly toolChoice?: "auto" | "none";
	readonly output?: OutputFormat;
	readonly stopSequences?: readonly string[];
	readonly effort?: Effort;
	/**
	 * Ask the provider to cache the request's prefix (tools, system prompt,
	 * messages), so the next request that starts the same way reads it at the
	 * cache price instead of the full input price. Claude caches only when
	 * asked, for 5 minutes from the last read; the OpenAI-compatible services
	 * cache on their own, or not at all, and ignore the option. Check
	 * `usage.cacheReadTokens` to see it work.
	 */
	readonly cache?: boolean;
	/**
	 * Tools the provider runs on its own servers: code execution, its skills,
	 * and the MCP servers it calls itself. Only the drivers that declare the
	 * `serverTools` feature take it (Anthropic); the others refuse the request
	 * with `E_POLARIS_UNSUPPORTED`.
	 */
	readonly server?: ServerTools;
	/**
	 * Provider-specific fields, passed through by the driver that knows them
	 * and ignored by the others.
	 */
	readonly providerOptions?: { readonly [provider: string]: unknown };
}

/**
 * What a provider runs on its own side for a request. Its tool calls never
 * reach the application: they come back as `provider` parts, with their
 * results, and the run goes on without polaris running anything.
 */
export interface ServerTools {
	/**
	 * Let the model run code in the provider's container. Implied by `skills`,
	 * which need it.
	 */
	readonly codeExecution?: boolean;
	/** Skills the provider loads into the container, at most 20. */
	readonly skills?: readonly ServerSkill[];
	/** MCP servers the provider connects to and calls itself. */
	readonly mcpServers?: readonly ServerMcpServer[];
	/**
	 * The container to work in again: a previous response's `container.id`,
	 * so the files it holds are still there. `run()` carries it from one step
	 * to the next by itself.
	 */
	readonly container?: string;
}

/** A skill the provider runs, as it knows it. */
export interface ServerSkill {
	/** `anthropic` for the provider's own skills (`xlsx`, `pptx`…), `custom` for one uploaded to the account. */
	readonly source: "anthropic" | "custom";
	/** `xlsx`, or a custom skill's `skill_…` id. */
	readonly id: string;
	/** A version the provider names (`20251013`, `skver_…`). Default `latest`. */
	readonly version?: string;
}

/** An MCP server the provider calls over the internet. */
export interface ServerMcpServer {
	/** Its name in the request: unique, and how the model's calls name it. */
	readonly name: string;
	/** Its `https://` endpoint (Streamable HTTP or SSE). */
	readonly url: string;
	/** Sent to the server as its OAuth bearer token. Redacted from logs and errors. */
	readonly authorizationToken?: string;
	/** Only these of its tools. Default: all of them. */
	readonly tools?: readonly string[];
}

/**
 * Why the model stopped.
 *
 * - `end`: it finished its reply.
 * - `max_tokens`: it hit the output limit; the reply is cut.
 * - `tool_use`: it is waiting for tool results.
 * - `stop_sequence`: it wrote one of the request's stop sequences.
 * - `refusal`: the provider declined to answer; the content may be empty.
 * - `pause`: the provider paused a long turn; send the reply back to resume it.
 * - `content_filter`: the provider filtered the content.
 * - `other`: a reason polaris does not know yet.
 */
export type StopReason =
	| "end"
	| "max_tokens"
	| "tool_use"
	| "stop_sequence"
	| "refusal"
	| "pause"
	| "content_filter"
	| "other";

/**
 * Tokens a request used. Counts a provider does not report are 0 (see
 * `usageUnknown`). The three input counts do not overlap, so each is billed
 * at its own price.
 */
export interface Usage {
	/** Input tokens billed at the full input price: neither read from nor written to a cache. */
	readonly inputTokens: number;
	readonly outputTokens: number;
	/** Input tokens read from the provider's prompt cache. */
	readonly cacheReadTokens: number;
	/** Input tokens written to the provider's prompt cache. */
	readonly cacheWriteTokens: number;
	/**
	 * Requests to tools the provider ran itself, by tool, as it counts them:
	 * `{ codeExecutionRequests: 2 }`. Absent when it reports none. Tokens those
	 * tools read or wrote are in the counts above.
	 */
	readonly serverToolUse?: { readonly [counter: string]: number };
}

export interface ChatResponse {
	/** The provider's id for this response. */
	readonly id: string;
	/** The provider that answered, as its driver names itself. */
	readonly provider: string;
	/** The model that answered, as the provider reports it. */
	readonly model: string;
	readonly message: AssistantMessage & {
		readonly content: readonly AssistantPart[];
	};
	/** The text parts of the reply, joined. */
	readonly text: string;
	/** The tool calls of the reply, in order. */
	readonly toolCalls: readonly ToolCallPart[];
	readonly stopReason: StopReason;
	readonly usage: Usage;
	/**
	 * The provider reported no token counts, left out the input or output
	 * count, or reported counts that cannot be right (negative, fractional):
	 * `usage` holds 0 where it had nothing usable, the
	 * response has no `cost`, and a budget keeps the call's estimate.
	 */
	readonly usageUnknown?: boolean;
	/** What the request cost, when the config has a price for the model. */
	readonly cost?: Cost;
	/**
	 * The provider's container the reply ran code in, while it is kept: send
	 * its id back as `server.container` to work on its files again.
	 */
	readonly container?: ServerContainer;
}

/** A provider's code execution container. */
export interface ServerContainer {
	readonly id: string;
	/** When the provider drops it, as it reports it (ISO 8601). */
	readonly expiresAt?: string;
}

/**
 * What a stream yields: text and reasoning as they arrive, each tool call once
 * its arguments are complete, then exactly one `done` with the whole response.
 */
export type StreamEvent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "reasoning"; readonly text: string }
	| { readonly type: "tool_call"; readonly call: ToolCallPart }
	| { readonly type: "done"; readonly response: ChatResponse };

export interface EmbedRequest {
	/** Overrides the provider's configured embedding model for this request. */
	readonly model?: string;
	readonly inputs: readonly string[];
	/** Asks for vectors of this size, for models that can shorten them. */
	readonly dimensions?: number;
}

export interface EmbedResponse {
	readonly provider: string;
	readonly model: string;
	/** The length of every vector. */
	readonly dimensions: number;
	/** One vector per input, in input order. */
	readonly vectors: readonly Float32Array[];
	readonly usage: { readonly inputTokens: number };
	/**
	 * The provider reported no token count, or one that cannot be right: the
	 * response has no `cost`, and a budget keeps the call's estimate.
	 */
	readonly usageUnknown?: boolean;
	/** What the request cost, when the config has a price for the model. */
	readonly cost?: Cost;
}

/** The `fetch` signature: what a driver sends its HTTP requests through. */
export type Transport = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

/**
 * What polaris hands a driver for one call.
 *
 * A driver sends every HTTP request through `fetch` and passes it `signal`:
 * that is how the deadline, the response size bound and the caller's
 * cancellation reach the wire.
 */
export interface DriverCall {
	readonly fetch: Transport;
	readonly signal: AbortSignal;
	/**
	 * A key for this call only (an account's own key), to use instead of the
	 * configured one. polaris keeps it out of the errors it raises.
	 */
	readonly apiKey: string | undefined;
	/**
	 * Declares a credential this call sends, as it goes out: a key read from
	 * the environment when the call starts, a header value once Fetch has
	 * trimmed it. polaris keeps it out of the error the call raises, along with
	 * the driver's `secrets`.
	 */
	readonly declareSecret: (secret: string) => void;
}

/** A driver's defaults for a request that sets none. */
export interface DriverDefaults {
	readonly model?: string;
	readonly embeddingModel?: string;
	readonly maxTokens?: number;
	readonly streamMaxTokens?: number;
}

/** The request features a driver can serve. */
export interface DriverFeatures {
	readonly tools: boolean;
	readonly structuredOutput: boolean;
	readonly images: boolean;
	/** Takes a request's `server` tools. Default false. */
	readonly serverTools?: boolean;
}

/**
 * A provider, as polaris drives it. Implement `stream` and `embed` only when
 * the provider has them: polaris answers a call to a missing one with
 * `E_POLARIS_UNSUPPORTED` before anything is sent.
 */
export interface PolarisDriver {
	/** The provider's name, carried by every response (`anthropic`, `openai-compatible`…). */
	readonly provider: string;
	readonly features: DriverFeatures;
	/**
	 * What a request uses when it sets none, so polaris can price a request
	 * before it is sent (a budget needs it).
	 */
	readonly defaults?: DriverDefaults;
	/**
	 * The credentials the driver sends on every call, as they go out: its
	 * configured key, the values of headers it was given. polaris keeps them
	 * out of the errors it raises, as it does a per-call key. A credential
	 * that can change from one call to the next (one the driver reads from the
	 * environment) is declared per call with `DriverCall.declareSecret`.
	 */
	readonly secrets?: readonly string[];
	chat(request: ChatRequest, call: DriverCall): Promise<ChatResponse>;
	stream?(request: ChatRequest, call: DriverCall): AsyncIterable<StreamEvent>;
	embed?(request: EmbedRequest, call: DriverCall): Promise<EmbedResponse>;
}

/** Builds a driver the first time its provider is used. */
export type ProviderFactory = () => PolarisDriver;

/** Bounds every provider call. */
export interface PolarisOptions {
	/** Prices by model, to put a cost on every response and to keep budgets. */
	readonly pricing?: Pricing;
	/** Spending limits per scope (a user, a tenant), checked before each request. */
	readonly budget?: BudgetConfig;
	/** Receives every exchange with a provider, without message content by default. */
	readonly log?: ExchangeLog;
	/** Deadline for one call, streams included, in ms. Default 600 000 (10 minutes). */
	readonly timeout?: number;
	/** Largest response body accepted from a provider, in bytes. Default 32 MiB. */
	readonly maxResponseBytes?: number;
	/** The `fetch` every call goes through. Default: the global `fetch`. */
	readonly fetch?: Transport;
}

export interface PolarisConfig<
	KnownProviders extends Record<string, ProviderFactory>,
> extends PolarisOptions {
	/** The provider `use()` returns when given no name. */
	readonly default?: keyof KnownProviders & string;
	readonly providers: KnownProviders;
	/**
	 * Where `PolarisProvider` and `ream polaris:index` find the application's
	 * tools and skills (see `@c9up/polaris/catalog`). `false`: none.
	 */
	readonly catalog?: CatalogConfig | false;
}

/**
 * The providers an application declared, by name. Empty until the
 * application augments it with {@link InferProviders}.
 */
// biome-ignore lint/suspicious/noEmptyInterface: an application extends this interface by declaration merging; a type alias cannot be merged.
export interface ProvidersList {}

/** The providers a config declares, to augment {@link ProvidersList} with. */
export type InferProviders<
	T extends { readonly providers: Record<string, ProviderFactory> },
> = T["providers"];
