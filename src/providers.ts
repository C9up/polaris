/**
 * One helper per provider polaris ships, as @adonisjs/mail's `transports`:
 *
 *   defineConfig({
 *     default: 'claude',
 *     providers: { claude: providers.anthropic({ model: 'claude-opus-5-5' }) },
 *   })
 *
 * A helper returns a factory; the driver is built, and its SDK loaded, the
 * first time the provider is used.
 */

import { anthropic } from "./drivers/anthropic.js";

export const providers = {
	anthropic,
};

export type { AnthropicConfig } from "./drivers/anthropic.js";
