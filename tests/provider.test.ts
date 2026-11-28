import { afterEach, describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import PolarisProvider, {
	type PolarisAppContext,
} from "../src/PolarisProvider.js";
import { createResponse } from "../src/response.js";
import polaris, { clearPolaris, getPolaris } from "../src/services/main.js";
import { asRequested, makeDriver } from "./helpers.js";

/** The slice of ream's container and config store the provider uses. */
function app(config: Record<string, unknown>) {
	const factories = new Map<string | symbol, () => unknown>();
	const instances = new Map<string | symbol, unknown>();
	const context: PolarisAppContext = {
		container: {
			singleton(token, factory) {
				factories.set(token, factory);
			},
			has: (token) => factories.has(token),
			async resolve<T>(token: string | symbol): Promise<T> {
				if (!instances.has(token)) {
					const factory = factories.get(token);
					if (!factory) throw new Error(`nothing bound to ${String(token)}`);
					instances.set(token, await factory());
				}
				return asRequested<T>(instances.get(token));
			},
		},
		config: {
			get: <T>(key: string) => asRequested<T | undefined>(config[key]),
		},
	};
	return { context, factories };
}

afterEach(() => clearPolaris());

describe("PolarisProvider", () => {
	it("builds the manager from config/polaris and publishes it to services/main", async () => {
		const { context } = app({
			polaris: { default: "main", providers: { main: () => makeDriver() } },
		});
		const provider = new PolarisProvider(context);
		provider.register();
		await provider.boot();

		const manager = await context.container.resolve("polaris.manager");
		expect(manager).toBeInstanceOf(Polaris);
		expect(getPolaris()).toBe(manager);
		expect(polaris.use().provider).toBe("test");
	});

	it("fails the boot when there is no polaris config", async () => {
		const { context } = app({});
		const provider = new PolarisProvider(context);
		provider.register();
		await expect(provider.boot()).rejects.toThrow(
			errors.E_POLARIS_MISSING_CONFIG,
		);
	});

	it("keeps a manager the application bound first", async () => {
		const own = new Polaris({
			providers: { mine: () => makeDriver({ provider: "mine" }) },
		});
		const { context } = app({});
		context.container.singleton("polaris.manager", () => own);

		const provider = new PolarisProvider(context);
		provider.register();
		await provider.boot();
		expect(getPolaris()).toBe(own);
	});

	it("releases services/main on shutdown, only while it is still its own", async () => {
		const config = { polaris: { providers: { main: () => makeDriver() } } };
		const first = new PolarisProvider(app(config).context);
		first.register();
		await first.boot();

		const second = new PolarisProvider(app(config).context);
		second.register();
		await second.boot();
		const current = getPolaris();

		await first.shutdown();
		expect(getPolaris()).toBe(current);
		await second.shutdown();
		expect(getPolaris()).toBeUndefined();
	});
});

describe("services/main before boot", () => {
	it("throws E_POLARIS_NOT_BOOTED on use, and stays safe for a module loader", () => {
		expect(() => polaris.use()).toThrow(errors.E_POLARIS_NOT_BOOTED);
		expect(Reflect.get(polaris, "then")).toBeUndefined();
		expect(Reflect.get(polaris, Symbol.toStringTag)).toBeUndefined();
	});
});

describe("createResponse", () => {
	it("derives text and tool calls from the content, and fills missing usage with 0", () => {
		const response = createResponse({
			id: "r",
			provider: "p",
			model: "m",
			stopReason: "tool_use",
			usage: { inputTokens: 12 },
			content: [
				{ type: "reasoning", text: "thinking", provider: "p" },
				{ type: "text", text: "Let me " },
				{ type: "tool_call", id: "t1", name: "lookup", input: { q: 1 } },
				{ type: "text", text: "check." },
			],
		});
		expect(response.text).toBe("Let me check.");
		expect(response.toolCalls).toEqual([
			{ type: "tool_call", id: "t1", name: "lookup", input: { q: 1 } },
		]);
		expect(response.usage).toEqual({
			inputTokens: 12,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
	});
});
