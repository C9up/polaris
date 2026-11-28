import { afterEach, describe, expect, it, vi } from "vitest";
import { ask } from "./helpers.js";

afterEach(() => {
	vi.doUnmock("@anthropic-ai/sdk");
	vi.resetModules();
});

describe("Anthropic driver without its SDK", () => {
	it("says which package to install, and loads it on a later call once it is there", async () => {
		vi.resetModules();
		vi.doMock("@anthropic-ai/sdk", () => {
			throw new Error("Cannot find package '@anthropic-ai/sdk'");
		});
		const { Polaris } = await import("../src/Polaris.js");
		const { providers } = await import("../src/providers.js");
		const errors = await import("../src/errors.js");
		const claude = new Polaris({
			providers: {
				claude: providers.anthropic({
					model: "m",
					apiKey: "sk-ant-missing-01",
				}),
			},
			fetch: async () => new Response("{}"),
		}).use("claude");

		const error = await claude.chat(ask()).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_CONFIG);
		expect(String(Reflect.get(Object(error), "message"))).toContain(
			"install it next to @c9up/polaris",
		);

		vi.doUnmock("@anthropic-ai/sdk");
		const retried = await claude.chat(ask()).catch((caught: unknown) => caught);
		expect(retried).not.toBeInstanceOf(errors.E_POLARIS_INVALID_CONFIG);
	});
});
