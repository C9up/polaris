/**
 * The Anthropic driver: Claude through the official SDK (`@anthropic-ai/sdk`,
 * an optional peer, loaded on the first request).
 *
 * Requests go through the SDK's beta namespace, which is the general one plus
 * the beta features (server-side refusal fallbacks among them): one request
 * shape and one response shape whether or not a beta is turned on.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
	E_POLARIS_INVALID_CONFIG,
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_PROVIDER_REJECTED,
	E_POLARIS_PROVIDER_UNREACHABLE,
	E_POLARIS_RESPONSE_TOO_LARGE,
} from "../errors.js";
import { MAX_TIMEOUT } from "../PolarisClient.js";

import { createResponse } from "../response.js";
import { serverSecrets, serverToolsProblem } from "../server-tools.js";
import type {
	AssistantPart,
	ChatRequest,
	ChatResponse,
	DriverCall,
	DriverDefaults,
	DriverFeatures,
	JsonSchema,
	Message,
	Origin,
	PolarisDriver,
	ProviderFactory,
	ServerTools,
	StopReason,
	StreamEvent,
	ToolCallPart,
} from "../types.js";
import { errorForStatus } from "./status.js";

type Sdk = typeof Anthropic;
/** The request fields shared by a streamed and a one-shot request. */
type Params = BetaMessageStreamParams;
type BlockParam = Anthropic.Beta.BetaContentBlockParam;
type Block = Anthropic.Beta.BetaContentBlock;
type MessageParam = Anthropic.Beta.BetaMessageParam;

const PROVIDER = "anthropic";
/** What the server-side refusal fallback needs turned on. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** What the MCP connector (`mcp_servers`) needs turned on. */
const MCP_BETA = "mcp-client-2025-11-20";
/** The code execution tool, which runs skills too. */
const CODE_EXECUTION = {
	type: "code_execution_20260521",
	name: "code_execution",
} as const;
/** The most skills one request may load. */
const MAX_SKILLS = 20;
/** Output limits when the request sets none: the SDK's own guidance. */
const DEFAULT_MAX_TOKENS = 16_000;
const DEFAULT_STREAM_MAX_TOKENS = 64_000;

export interface AnthropicConfig {
	/** The model every request uses unless it names another. */
	readonly model: string;
	/**
	 * The API key. Without one, the SDK reads `ANTHROPIC_API_KEY` (or another
	 * credential it knows) from the environment. A per-call key overrides it.
	 */
	readonly apiKey?: string;
	/** Another endpoint speaking the Anthropic API. */
	readonly baseURL?: string;
	/** Output limit when a request sets none. Default 16 000, 64 000 for a stream. */
	readonly maxTokens?: number;
	/**
	 * Retries of a rate-limited, overloaded or failed request, honouring the
	 * provider's `retry-after`, all within the call's deadline. Default 2.
	 */
	readonly maxRetries?: number;
	/**
	 * Server-side fallback when the model declines a request: `'default'` lets
	 * the API pick the fallback model, or name them. Turns on its beta.
	 */
	readonly fallbacks?: "default" | readonly { readonly model: string }[];
	/** Further `anthropic-beta` flags sent with every request. */
	readonly betas?: readonly string[];
	/**
	 * Server-side tools every request gets: code execution, skills, MCP
	 * servers. Each one a request's `server` sets replaces this one's.
	 */
	readonly server?: Omit<ServerTools, "container">;
}

const FEATURES: DriverFeatures = {
	tools: true,
	structuredOutput: true,
	images: true,
	serverTools: true,
};

/** A provider factory for Claude: `providers: { claude: anthropic({ model }) }`. */
export function anthropic(config: AnthropicConfig): ProviderFactory {
	return () => new AnthropicDriver(config);
}

/** What the driver loads from the SDK on its first request. */
interface Loaded {
	readonly Anthropic: Sdk;
	/**
	 * The SDK's own rewrite of a JSON Schema into what Claude's structured
	 * output accepts: `additionalProperties: false` on every object, and the
	 * constraints it does not enforce (`minLength`, `minimum`…) moved into the
	 * description. polaris checks the answer against the full schema after.
	 */
	readonly strictSchema: (
		schema: Record<string, unknown>,
	) => Record<string, unknown>;
}

let loading: Promise<Loaded> | undefined;

function loadSdk(): Promise<Loaded> {
	loading ??= Promise.all([
		import("@anthropic-ai/sdk"),
		import("@anthropic-ai/sdk/lib/transform-json-schema"),
	]).then(
		([sdk, transform]) => ({
			Anthropic: sdk.default,
			strictSchema: (schema) => transform.transformJSONSchema(schema),
		}),
		(cause: unknown) => {
			loading = undefined;
			throw new E_POLARIS_INVALID_CONFIG(
				[
					"the Anthropic driver needs @anthropic-ai/sdk; install it next to @c9up/polaris",
				],
				{ cause },
			);
		},
	);
	return loading;
}

class AnthropicDriver implements PolarisDriver {
	readonly provider = PROVIDER;
	readonly features = FEATURES;
	readonly defaults: DriverDefaults;
	readonly #config: AnthropicConfig;

	constructor(config: AnthropicConfig) {
		if (typeof config.model !== "string" || config.model.trim() === "") {
			throw new E_POLARIS_INVALID_CONFIG([
				"the Anthropic driver needs a `model`",
			]);
		}
		if (config.maxTokens !== undefined && !isCount(config.maxTokens)) {
			throw new E_POLARIS_INVALID_CONFIG([
				"the Anthropic driver's `maxTokens` must be a positive integer",
			]);
		}
		if (
			config.maxRetries !== undefined &&
			!(Number.isInteger(config.maxRetries) && config.maxRetries >= 0)
		) {
			throw new E_POLARIS_INVALID_CONFIG([
				"the Anthropic driver's `maxRetries` must be an integer, 0 or more",
			]);
		}
		const problem =
			config.server !== undefined
				? serverToolsProblem(config.server)
				: undefined;
		if (problem !== undefined) {
			throw new E_POLARIS_INVALID_CONFIG([`the Anthropic driver's ${problem}`]);
		}
		this.#config = config;
		this.defaults = {
			model: config.model,
			maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
			streamMaxTokens: config.maxTokens ?? DEFAULT_STREAM_MAX_TOKENS,
		};
	}

	async chat(request: ChatRequest, call: DriverCall): Promise<ChatResponse> {
		const { Anthropic: sdk, strictSchema } = await loadSdk();
		const client = this.#client(sdk, call);
		try {
			const message = await client.beta.messages.create(
				{ ...this.#params(request, false, strictSchema, call), stream: false },
				{ signal: call.signal },
			);
			return toResponse(message);
		} catch (error) {
			throw toPolarisError(sdk, error);
		}
	}

	async *stream(
		request: ChatRequest,
		call: DriverCall,
	): AsyncGenerator<StreamEvent, void, undefined> {
		const { Anthropic: sdk, strictSchema } = await loadSdk();
		const client = this.#client(sdk, call);
		const stream = client.beta.messages.stream(
			this.#params(request, true, strictSchema, call),
			{
				signal: call.signal,
			},
		);
		let ended = false;
		try {
			for await (const event of stream) {
				if (event.type === "content_block_delta") {
					if (event.delta.type === "text_delta") {
						yield { type: "text", text: event.delta.text };
					} else if (event.delta.type === "thinking_delta") {
						yield { type: "reasoning", text: event.delta.thinking };
					}
				} else if (event.type === "content_block_stop") {
					// The SDK has parsed the tool's arguments by the time its block
					// closes; before that they are a partial JSON string.
					const block = stream.currentMessage?.content[event.index];
					if (block?.type === "tool_use") {
						yield { type: "tool_call", call: toToolCall(block) };
					}
				}
			}
			const response = toResponse(await stream.finalMessage());
			ended = true;
			yield { type: "done", response };
		} catch (error) {
			throw toPolarisError(sdk, error);
		} finally {
			if (!ended) stream.abort();
		}
	}

	/**
	 * One client per call: the call's own key and its bounded `fetch`. The
	 * credentials it holds (the configured key, or what the SDK read from the
	 * environment as it was built) and the ones each request carries are
	 * declared for this call, so an error is scrubbed of what was used, even
	 * if the environment changes before it comes back.
	 */
	#client(sdk: Sdk, call: DriverCall): Anthropic {
		const client = new sdk({
			apiKey: call.apiKey ?? this.#config.apiKey,
			baseURL: this.#config.baseURL,
			fetch: (input, init) => {
				declareCredentials(call, init?.headers);
				return call.fetch(input, init);
			},
			maxRetries: this.#config.maxRetries ?? 2,
			// polaris enforces the call's deadline through its signal. Set
			// explicitly so the SDK does not refuse a long non-streamed request
			// on a timeout of its own.
			timeout: MAX_TIMEOUT,
		});
		for (const secret of [client.apiKey, client.authToken]) {
			if (secret !== null) call.declareSecret(secret);
		}
		return client;
	}

	#params(
		request: ChatRequest,
		streaming: boolean,
		strictSchema: Loaded["strictSchema"],
		call: DriverCall,
	): Params {
		const config = this.#config;
		// The configured MCP tokens this request carries (the request's own
		// are polaris's to scrub).
		for (const secret of serverSecrets(config.server)) {
			call.declareSecret(secret);
		}
		const extra = providerOptions(request);
		const server = serverParams(config.server, request);
		const betas = [
			...new Set([
				...(config.betas ?? []),
				...(config.fallbacks !== undefined ? [FALLBACK_BETA] : []),
				...server.betas,
			]),
		];
		const outputConfig: Anthropic.Beta.BetaOutputConfig = {
			...(request.effort !== undefined ? { effort: request.effort } : {}),
			...(request.output !== undefined
				? {
						format: {
							type: "json_schema",
							schema: outputSchema(strictSchema, request.output.schema),
						},
					}
				: {}),
		};
		const tools: Anthropic.Beta.BetaToolUnion[] = [
			...(request.tools ?? []).map((tool) => ({
				name: tool.name,
				description: tool.description,
				input_schema: inputSchema(tool.name, tool.inputSchema),
			})),
			...server.tools,
		];

		return {
			// Before the raw fields, so `providerOptions.anthropic` can refine it
			// (a 1-hour `ttl`).
			...(request.cache === true
				? { cache_control: { type: "ephemeral" as const } }
				: {}),
			...extra,
			model: request.model ?? config.model,
			max_tokens:
				request.maxTokens ??
				config.maxTokens ??
				(streaming ? DEFAULT_STREAM_MAX_TOKENS : DEFAULT_MAX_TOKENS),
			messages: toMessageParams(request.messages),
			...(request.system !== undefined ? { system: request.system } : {}),
			...(tools.length > 0 ? { tools } : {}),
			...server.fields,
			...(request.toolChoice !== undefined
				? { tool_choice: { type: request.toolChoice } }
				: {}),
			...(request.stopSequences !== undefined
				? { stop_sequences: [...request.stopSequences] }
				: {}),
			...(Object.keys(outputConfig).length > 0
				? { output_config: outputConfig }
				: {}),
			...(config.fallbacks !== undefined
				? {
						fallbacks:
							config.fallbacks === "default"
								? "default"
								: config.fallbacks.map((fallback) => ({
										model: fallback.model,
									})),
					}
				: {}),
			...(betas.length > 0 ? { betas } : {}),
		};
	}
}

/** What a request's server-side tools add to it. */
interface ServerParams {
	readonly tools: Anthropic.Beta.BetaToolUnion[];
	readonly fields: Pick<Params, "container" | "mcp_servers">;
	readonly betas: readonly string[];
}

/**
 * The request fields for the server-side tools: the config's, each one the
 * request sets replacing it. Skills run in the code execution container, so
 * they bring its tool; each MCP server is named by one `mcp_toolset`.
 */
function serverParams(
	defaults: AnthropicConfig["server"],
	request: ChatRequest,
): ServerParams {
	const asked = request.server;
	const skills = asked?.skills ?? defaults?.skills ?? [];
	const mcpServers = asked?.mcpServers ?? defaults?.mcpServers ?? [];
	const codeExecution =
		skills.length > 0 ||
		(asked?.codeExecution ?? defaults?.codeExecution) === true;
	const container = asked?.container;

	if (skills.length > MAX_SKILLS) {
		throw new E_POLARIS_INVALID_REQUEST([
			`Claude loads at most ${MAX_SKILLS} skills per request, not ${skills.length}`,
		]);
	}
	if (
		codeExecution &&
		(request.tools ?? []).some((tool) => tool.name === CODE_EXECUTION.name)
	) {
		throw new E_POLARIS_INVALID_REQUEST([
			`a tool is named '${CODE_EXECUTION.name}', the name of Claude's code execution tool`,
		]);
	}

	const tools: Anthropic.Beta.BetaToolUnion[] = [
		...(codeExecution ? [CODE_EXECUTION] : []),
		...mcpServers.map(
			(mcp): Anthropic.Beta.BetaMCPToolset => ({
				type: "mcp_toolset",
				mcp_server_name: mcp.name,
				// Only the tools named: the others are turned off.
				...(mcp.tools !== undefined
					? {
							default_config: { enabled: false },
							configs: Object.fromEntries(
								mcp.tools.map((tool) => [tool, { enabled: true }]),
							),
						}
					: {}),
			}),
		),
	];
	const fields: ServerParams["fields"] = {
		...(skills.length > 0
			? {
					container: {
						...(container !== undefined ? { id: container } : {}),
						skills: skills.map((skill) => ({
							type: skill.source,
							skill_id: skill.id,
							version: skill.version ?? "latest",
						})),
					},
				}
			: container !== undefined
				? { container }
				: {}),
		...(mcpServers.length > 0
			? {
					mcp_servers: mcpServers.map((mcp) => ({
						type: "url" as const,
						name: mcp.name,
						url: mcp.url,
						...(mcp.authorizationToken !== undefined
							? { authorization_token: mcp.authorizationToken }
							: {}),
					})),
				}
			: {}),
	};
	return {
		tools,
		fields,
		betas: mcpServers.length > 0 ? [MCP_BETA] : [],
	};
}

/** A structured output's schema as Claude takes it; a schema it cannot take is the request's fault. */
function outputSchema(
	strictSchema: Loaded["strictSchema"],
	schema: JsonSchema,
): Record<string, unknown> {
	try {
		return strictSchema({ ...schema });
	} catch (cause) {
		throw new E_POLARIS_INVALID_REQUEST(
			[
				`the output schema cannot be sent to Claude: ${cause instanceof Error ? cause.message : String(cause)}`,
			],
			{ cause },
		);
	}
}

/** `providerOptions.anthropic`: raw request fields, sent as they are. */
function providerOptions(request: ChatRequest): Record<string, unknown> {
	const value: unknown = request.providerOptions?.[PROVIDER];
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new E_POLARIS_INVALID_REQUEST([
			"providerOptions.anthropic must be an object of request fields",
		]);
	}
	return { ...value };
}

function inputSchema(
	name: string,
	schema: JsonSchema,
): Anthropic.Beta.BetaTool.InputSchema {
	if (schema.type !== undefined && schema.type !== "object") {
		throw new E_POLARIS_INVALID_REQUEST([
			`the input schema of tool '${name}' must describe an object`,
		]);
	}
	return { ...schema, type: "object" };
}

function toMessageParams(messages: readonly Message[]): MessageParam[] {
	const params: MessageParam[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			params.push({
				role: "user",
				content:
					typeof message.content === "string"
						? message.content
						: message.content.map((part): BlockParam => {
								if (part.type === "text")
									return { type: "text", text: part.text };
								if (part.type === "image") {
									return {
										type: "image",
										source: {
											type: "base64",
											media_type: part.mediaType,
											data: part.data,
										},
									};
								}
								return {
									type: "tool_result",
									tool_use_id: part.toolCallId,
									content: part.content,
									...(part.isError ? { is_error: true } : {}),
								};
							}),
			});
			continue;
		}

		if (typeof message.content === "string") {
			params.push({ role: "assistant", content: message.content });
			continue;
		}
		const content = message.content.flatMap(toAssistantBlock);
		// A turn left empty (only another provider's blocks) is dropped rather
		// than sent empty, which the API refuses.
		if (content.length > 0) params.push({ role: "assistant", content });
	}
	return params;
}

/** An assistant part as Claude takes it back: its own block when it has one. */
function toAssistantBlock(part: AssistantPart): BlockParam[] {
	const own = ownBlock(part.origin);
	if (own !== undefined) return [own];
	switch (part.type) {
		case "text":
			return [{ type: "text", text: part.text }];
		case "tool_call":
			return [
				{ type: "tool_use", id: part.id, name: part.name, input: part.input },
			];
		// Reasoning without Claude's signature, and another provider's blocks,
		// cannot be sent: Claude would reject them.
		case "reasoning":
		case "provider":
			return [];
	}
}

/**
 * The block an origin holds, when it is one this driver produced. It came
 * from a Claude response, which the API takes back as a request block as it
 * is; only its shape can be checked here.
 */
function ownBlock(origin: Origin | undefined): BlockParam | undefined {
	if (origin === undefined || origin.provider !== PROVIDER) return undefined;
	return isBlockParam(origin.block) ? origin.block : undefined;
}

function isBlockParam(value: unknown): value is BlockParam {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "type") === "string"
	);
}

function toResponse(message: Anthropic.Beta.BetaMessage): ChatResponse {
	return createResponse({
		id: message.id,
		provider: PROVIDER,
		model: message.model,
		content: message.content.map(toPart),
		stopReason: toStopReason(message.stop_reason),
		// As reported: `createResponse` checks the counts. A gateway speaking the
		// API may leave usage out, whatever the SDK's types say.
		usage:
			typeof message.usage === "object" && message.usage !== null
				? {
						inputTokens: message.usage.input_tokens,
						outputTokens: message.usage.output_tokens,
						cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
						cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
						serverToolUse: serverToolUse(message.usage.server_tool_use),
					}
				: undefined,
		...readContainer(message.container),
	});
}

/**
 * The server tool counters, renamed: `code_execution_requests` becomes
 * `codeExecutionRequests`. Read whole, the SDK types only some of them.
 */
function serverToolUse(reported: unknown): Record<string, unknown> | undefined {
	if (typeof reported !== "object" || reported === null) return undefined;
	return Object.fromEntries(
		Object.entries(reported).map(([counter, count]) => [
			counter.replace(/_([a-z0-9])/g, (_, letter: string) =>
				letter.toUpperCase(),
			),
			count,
		]),
	);
}

/** The reply's container, when it ran code in one. */
function readContainer(
	container: unknown,
): { container: { id: string; expiresAt?: string } } | Record<string, never> {
	if (typeof container !== "object" || container === null) return {};
	const id: unknown = Reflect.get(container, "id");
	if (typeof id !== "string" || id === "") return {};
	const expiresAt: unknown = Reflect.get(container, "expires_at");
	return {
		container: {
			id,
			...(typeof expiresAt === "string" ? { expiresAt } : {}),
		},
	};
}

function toPart(block: Block): AssistantPart {
	const origin: Origin = { provider: PROVIDER, block };
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text, origin };
		case "thinking":
			return { type: "reasoning", text: block.thinking, origin };
		case "redacted_thinking":
			return { type: "reasoning", text: "", origin };
		case "tool_use":
			return toToolCall(block);
		default:
			return { type: "provider", origin };
	}
}

function toToolCall(block: Anthropic.Beta.BetaToolUseBlock): ToolCallPart {
	return {
		type: "tool_call",
		id: block.id,
		name: block.name,
		input: block.input,
		origin: { provider: PROVIDER, block },
	};
}

function toStopReason(
	reason: Anthropic.Beta.BetaStopReason | null,
): StopReason {
	switch (reason) {
		case "end_turn":
			return "end";
		case "max_tokens":
		case "model_context_window_exceeded":
			return "max_tokens";
		case "stop_sequence":
			return "stop_sequence";
		case "tool_use":
			return "tool_use";
		case "pause_turn":
		case "compaction":
			return "pause";
		case "refusal":
			return "refusal";
		default:
			return "other";
	}
}

/** The polaris error for what the SDK raised. */
function toPolarisError(sdk: Sdk, error: unknown): unknown {
	// polaris's own bounds, which the SDK wraps when they fire inside `fetch`:
	// the response size, and a redirect refused.
	const bound =
		findCause(error, E_POLARIS_RESPONSE_TOO_LARGE) ??
		findCause(error, E_POLARIS_PROVIDER_REJECTED);
	if (bound !== undefined) return bound;
	// A cancelled call: polaris reports it from the signal.
	if (error instanceof sdk.APIUserAbortError) return error;

	if (error instanceof sdk.APIConnectionError) {
		return new E_POLARIS_PROVIDER_UNREACHABLE([PROVIDER, error.message], {
			cause: error,
		});
	}
	if (error instanceof sdk.APIError) {
		const detail =
			error.requestID != null
				? `${error.message} (request ${error.requestID})`
				: error.message;
		return errorForStatus(PROVIDER, error.status ?? 0, detail, error);
	}
	return error;
}

/**
 * Declares the credentials a request carries, as Fetch sends them: the
 * `x-api-key`, and the token of an `Authorization: Bearer`.
 */
function declareCredentials(
	call: DriverCall,
	init: HeadersInit | undefined,
): void {
	const headers = new Headers(init);
	const key = headers.get("x-api-key");
	if (key !== null) call.declareSecret(key);
	const authorization = headers.get("authorization");
	if (authorization !== null) {
		call.declareSecret(authorization.replace(/^Bearer[\t ]+/i, ""));
	}
}

function findCause<T>(
	error: unknown,
	type: abstract new (...args: never[]) => T,
): T | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current !== undefined; depth++) {
		if (current instanceof type) return current;
		current = current instanceof Error ? current.cause : undefined;
	}
	return undefined;
}

function isCount(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}
