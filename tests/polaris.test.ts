import { describe, expect, expectTypeOf, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { defineConfig, Polaris } from "../src/Polaris.js";
import type { PolarisClient } from "../src/PolarisClient.js";
import type { ProviderFactory } from "../src/types.js";
import { ask, makeDriver, reply } from "./helpers.js";

describe("Polaris.use", () => {
	it("builds a provider on first use and hands back the same client after", () => {
		const factory = vi.fn(() => makeDriver());
		const polaris = new Polaris({ providers: { main: factory } });

		const first = polaris.use("main");
		const second = polaris.use("main");

		expect(first).toBe(second);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(first.name).toBe("main");
		expect(first.provider).toBe("test");
	});

	it("returns the default provider when given no name", () => {
		const polaris = new Polaris({
			default: "b",
			providers: {
				a: () => makeDriver({ provider: "a" }),
				b: () => makeDriver({ provider: "b" }),
			},
		});
		expect(polaris.use().provider).toBe("b");
	});

	it("refuses a nameless use() when the config sets no default", () => {
		const polaris = new Polaris({ providers: { a: () => makeDriver() } });
		expect(() => polaris.use()).toThrow(errors.E_POLARIS_NO_DEFAULT_PROVIDER);
	});

	it("refuses an undeclared name, prototype keys included, and lists the declared ones", () => {
		const providers: Record<string, ProviderFactory> = {
			a: () => makeDriver(),
			b: () => makeDriver(),
		};
		const polaris = new Polaris(defineConfig({ providers }));

		expect(() => polaris.use("missing")).toThrow(/Declared: a, b\./);
		expect(() => polaris.use("toString")).toThrow(
			errors.E_POLARIS_UNKNOWN_PROVIDER,
		);
	});

	it("refuses a factory that does not build a driver", () => {
		const providers: Record<string, ProviderFactory> = {};
		Reflect.set(providers, "broken", () => ({ provider: "x" }));
		const polaris = new Polaris({ providers });
		expect(() => polaris.use("broken")).toThrow(
			errors.E_POLARIS_INVALID_CONFIG,
		);
	});

	it("sends chat, stream and embed to the default provider", async () => {
		const polaris = new Polaris({
			default: "main",
			providers: {
				main: () =>
					makeDriver({
						chat: async () => reply("from main"),
						async *stream() {
							yield { type: "done", response: reply("streamed") };
						},
						embed: async () => ({
							provider: "test",
							model: "e",
							dimensions: 2,
							vectors: [new Float32Array([1, 2])],
							usage: { inputTokens: 1 },
						}),
					}),
			},
		});

		expect((await polaris.chat(ask())).text).toBe("from main");
		const events: string[] = [];
		for await (const event of polaris.stream(ask())) events.push(event.type);
		expect(events).toEqual(["done"]);
		expect((await polaris.embed({ inputs: ["x"] })).dimensions).toBe(2);
	});
});

describe("Polaris config", () => {
	const ok = () => makeDriver();

	it("refuses a config with no providers", () => {
		expect(() => new Polaris({ providers: {} })).toThrow(
			errors.E_POLARIS_INVALID_CONFIG,
		);
	});

	it("refuses a default that names no provider", () => {
		const providers: Record<string, ProviderFactory> = { a: ok };
		expect(() => new Polaris({ default: "b", providers })).toThrow(
			/default names 'b', which is not in providers \(a\)/,
		);
	});

	it("refuses a provider entry that is not a factory", () => {
		const providers: Record<string, ProviderFactory> = {};
		Reflect.set(providers, "a", "not a factory");
		expect(() => new Polaris({ providers })).toThrow(
			/providers\.a is not a provider factory/,
		);
	});

	it.each([0, -1, 1.5, 2_147_483_648])("refuses a timeout of %s", (timeout) => {
		expect(() => new Polaris({ timeout, providers: { a: ok } })).toThrow(
			errors.E_POLARIS_INVALID_CONFIG,
		);
	});

	it.each([0, -1, 0.5])(
		"refuses a maxResponseBytes of %s",
		(maxResponseBytes) => {
			expect(
				() => new Polaris({ maxResponseBytes, providers: { a: ok } }),
			).toThrow(errors.E_POLARIS_INVALID_CONFIG);
		},
	);
});

describe("defineConfig types", () => {
	it("types use() and default against the declared names", () => {
		const config = defineConfig({
			default: "claude",
			providers: { claude: () => makeDriver(), local: () => makeDriver() },
		});
		const polaris = new Polaris(config);

		expectTypeOf(polaris.use("local")).toEqualTypeOf<PolarisClient>();
		expectTypeOf(polaris.use)
			.parameter(0)
			.toEqualTypeOf<"claude" | "local" | undefined>();

		type Known = { claude: ProviderFactory; local: ProviderFactory };
		expectTypeOf<
			Parameters<typeof defineConfig<Known>>[0]["default"]
		>().toEqualTypeOf<"claude" | "local" | undefined>();
	});
});
