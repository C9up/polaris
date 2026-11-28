/**
 * `@c9up/polaris`: one API for language models, whatever the provider.
 */

import "./augmentations.js";

export * as errors from "./errors.js";
export {
	type DeclaredProviders,
	defineConfig,
	Polaris,
	type PolarisService,
} from "./Polaris.js";
export {
	type CallOptions,
	type ClientOptions,
	PolarisClient,
} from "./PolarisClient.js";
export {
	type AnthropicConfig,
	type OpenAICompatibleConfig,
	providers,
} from "./providers.js";
export { createResponse, type ResponseInput } from "./response.js";
export type * from "./types.js";
