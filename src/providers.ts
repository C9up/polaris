/**
 * One helper per provider polaris ships, as @adonisjs/mail's `transports`:
 *
 *   defineConfig({
 *     default: 'claude',
 *     providers: {
 *       claude: providers.anthropic({ model: 'claude-opus-5-5' }),
 *       local: providers.openaiCompatible({ baseURL: 'http://localhost:11434/v1', model: 'qwen3' }),
 *     },
 *   })
 *
 * A helper returns a factory; the driver is built, and its SDK loaded, the
 * first time the provider is used.
 */

import { anthropic } from "./drivers/anthropic.js";
import { openaiCompatible } from "./drivers/openai-compatible.js";

export const providers = {
	anthropic,
	openaiCompatible,
};

export type { AnthropicConfig } from "./drivers/anthropic.js";
export type { OpenAICompatibleConfig } from "./drivers/openai-compatible.js";
