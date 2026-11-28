/**
 * `@c9up/polaris`: one API for language models, whatever the provider.
 */

import "./augmentations.js";

export * as errors from "./errors.js";
export type { ExtractRequest, ExtractResult } from "./extract.js";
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
	type SseSink,
	type StreamToResult,
} from "./sse.js";
export {
	defineTool,
	type PolarisTool,
	type ToolContext,
	ToolError,
	type ToolOutcome,
	type ToolSpec,
} from "./tools.js";
export type * from "./types.js";
