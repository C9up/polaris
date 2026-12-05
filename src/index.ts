/**
 * `@c9up/polaris`: one API for language models, whatever the provider.
 */

import "./augmentations.js";

export {
	type BudgetConfig,
	type BudgetPeriod,
	type BudgetStore,
	memoryBudgetStore,
} from "./budget.js";
export type { Cost, ModelPrice, Pricing } from "./cost.js";
export * as errors from "./errors.js";
export type { ExtractRequest, ExtractResult } from "./extract.js";
export { JSON_SCHEMA_KEYWORDS, jsonSchema } from "./json-schema.js";
export type { ExchangeEntry, ExchangeLog } from "./log.js";
export {
	type DeclaredProviders,
	defineConfig,
	Polaris,
	type PolarisService,
} from "./Polaris.js";
export {
	type CallOptions,
	type ClientOptions,
	type ExtractOptions,
	PolarisClient,
	type RunEvent,
	type RunOptions,
	type RunRequest,
	type RunResult,
	type StreamToOptions,
} from "./PolarisClient.js";
export {
	type AnthropicConfig,
	type OpenAICompatibleConfig,
	providers,
} from "./providers.js";
export {
	type RedisBudgetClient,
	type RedisBudgetStoreOptions,
	type RedisBudgetTransaction,
	redisBudgetStore,
} from "./redis-budget.js";
export {
	addUsage,
	createResponse,
	NO_USAGE,
	type ResponseInput,
} from "./response.js";
export type {
	SchemaIssue,
	SchemaOutput,
	SchemaResult,
	StandardSchema,
} from "./schema.js";
export {
	ClientLeft,
	type DoneEventData,
	type RunDoneEventData,
	type SseFailure,
	type SseSink,
	type StreamRunToResult,
	type StreamToResult,
	type ToolResultEventData,
} from "./sse.js";
export type {
	FakeCall,
	FakeOptions,
	FakeProvider,
	FakeReply,
} from "./testing/FakeProvider.js";
export {
	defineTool,
	type ExecuteContext,
	type JsonSchemaToolSpec,
	MAX_RUN_TOOLS,
	type PolarisTool,
	type ToolContext,
	ToolError,
	type ToolOutcome,
	type ToolSpec,
} from "./tools.js";
export type * from "./types.js";
