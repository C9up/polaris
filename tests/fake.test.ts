import rune from "@c9up/rune";
import { describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import type { SseSink } from "../src/sse.js";
import { FakeProvider } from "../src/testing/index.js";
import { defineTool } from "../src/tools.js";
import type { StreamEvent } from "../src/types.js";
import { ask, makeDriver, rejection } from "./helpers.js";

function app() {
	return new Polaris({
		default: "claude",
		providers: {
			claude: () =>
				makeDriver({
					provider: "real",
					chat: async () => {
						throw new Error("the real provider was called");
					},
				}),
			local: () => makeDriver({ provider: "real" }),
		},
		pricing: {
			currency: "CHF",
			models: { "fake-model": { input: "1", output: "2" } },
		},
		budget: { limit: { "user:1": "0.00005" } },
	});
}

describe("polaris.fake()", () => {
	it("answers every provider from the script and records each request", async () => {
		const polaris = app();
		const fake = polaris.fake();
		fake.reply("Bonjour").reply({ text: "Salut", model: "other-model" });

		expect((await polaris.chat(ask("hi"))).text).toBe("Bonjour");
		const second = await polaris
			.use("local")
			.chat(
				{ ...ask("again"), system: "Be brief." },
				{ apiKey: "sk-account-0001" },
			);
		expect(second.model).toBe("other-model");

		expect(fake.calls.map((call) => [call.operation, call.provider])).toEqual([
			["chat", "claude"],
			["chat", "local"],
		]);
		expect(fake.calls[1]?.apiKey).toBe("sk-account-0001");
		fake.assertSentCount(2);
		fake.assertSent((request) => request.system === "Be brief.");
		fake.assertNotSent((request) => request.system === "Be rude.");
	});

	it("raises a clear error for a reply it was not given, and when an assertion fails", async () => {
		const polaris = app();
		const fake = polaris.fake();
		await expect(polaris.chat(ask())).rejects.toThrow(
			errors.E_POLARIS_FAKE_NO_REPLY,
		);
		expect(() => fake.assertSent((request) => request.system === "x")).toThrow(
			errors.E_POLARIS_ASSERTION_FAILED,
		);
		expect(() => fake.assertNotSent()).toThrow(
			/assertNotSent\(\) failed: 1 requests matched/,
		);
		expect(() => fake.assertSentCount(3)).toThrow(
			/expected 3 requests, received 1/,
		);
	});

	it("fails a request with the scripted error", async () => {
		const polaris = app();
		polaris
			.fake()
			.fail(new errors.E_POLARIS_RATE_LIMITED(["fake", "slow down"]));
		await expect(polaris.chat(ask())).rejects.toThrow(
			errors.E_POLARIS_RATE_LIMITED,
		);
	});

	it("streams the scripted reply, in the chunks given", async () => {
		const polaris = app();
		polaris.fake().reply({
			reasoning: "Hmm.",
			text: "Hello",
			chunks: ["Hel", "lo"],
			toolCalls: [{ name: "lookup", input: {}, id: "c1" }],
		});
		const events: StreamEvent[] = [];
		for await (const event of polaris.stream(ask())) events.push(event);
		expect(
			events.map((event) =>
				event.type === "text" ? `text:${event.text}` : event.type,
			),
		).toEqual(["reasoning", "text:Hel", "text:lo", "tool_call", "done"]);
	});

	it("drives a tool run and a structured answer, through either path", async () => {
		const polaris = app();
		const fake = polaris.fake();
		const lookup = defineTool({
			name: "canton_rule",
			description: "",
			schema: rune.create({ canton: rune.string() }),
			run: ({ canton }) => `${canton}: 4.5%`,
		});
		fake.callTool("canton_rule", { canton: "GE" }).reply("Geneva: 4.5%.");
		const run = await polaris.run({ ...ask(), tools: [lookup] });
		expect(run.response.text).toBe("Geneva: 4.5%.");

		const profile = rune.create({ canton: rune.string() });
		fake.replyJson({ canton: "VD" });
		expect(
			(await polaris.extract({ ...ask(), schema: profile })).value,
		).toEqual({ canton: "VD" });

		const viaTool = new Polaris({
			default: "main",
			providers: { main: () => makeDriver() },
		});
		viaTool
			.fake({ features: { structuredOutput: false } })
			.replyJson({ canton: "TI" });
		expect(
			(await viaTool.extract({ ...ask(), schema: profile, name: "profile" }))
				.value,
		).toEqual({ canton: "TI" });
	});

	it("reports usage, so prices and budgets run as they would against a provider", async () => {
		const polaris = app();
		polaris
			.fake()
			.reply({ text: "ok", usage: { inputTokens: 10, outputTokens: 5 } })
			.reply("never");
		expect((await polaris.chat(ask())).cost).toEqual({
			amount: "0.00002",
			currency: "CHF",
		});
		// 1000 output tokens at 2 per million (the fake's default limit) pass the 0.00005 left.
		await expect(polaris.chat(ask(), { scope: "user:1" })).rejects.toThrow(
			errors.E_POLARIS_BUDGET_EXCEEDED,
		);
	});

	it("embeds the same text to the same vector, or with the function given", async () => {
		const polaris = app();
		const fake = polaris.fake({ dimensions: 4 });
		const first = await polaris.embed({ inputs: ["Genève", "Vaud", "Genève"] });
		expect(first.dimensions).toBe(4);
		expect([...(first.vectors[0] ?? [])]).toEqual([
			...(first.vectors[2] ?? []),
		]);
		expect([...(first.vectors[0] ?? [])]).not.toEqual([
			...(first.vectors[1] ?? []),
		]);

		fake.embedWith((input) => [input.length, 0]);
		expect([
			...((await polaris.embed({ inputs: ["abc"] })).vectors[0] ?? []),
		]).toEqual([3, 0]);
	});

	it("streams to an SSE sink as a provider would", async () => {
		const polaris = app();
		polaris.fake().reply({ text: "Bonjour", chunks: ["Bon", "jour"] });
		const sent: string[] = [];
		const sink: SseSink = {
			send: (event) => {
				sent.push(event);
				return true;
			},
			onClose: () => undefined,
			end: () => undefined,
		};
		await polaris.streamTo(sink, ask());
		expect(sent).toEqual(["text", "text", "done"]);
	});

	it("goes back to the real providers on restore()", async () => {
		const polaris = app();
		polaris.fake().reply("fake");
		expect((await polaris.chat(ask())).text).toBe("fake");
		polaris.restore();
		expect(await rejection(polaris.chat(ask()))).toHaveProperty(
			"message",
			"the real provider was called",
		);
	});

	it("can be declared as a provider of its own", async () => {
		const fake = new FakeProvider();
		const polaris = new Polaris({
			default: "main",
			providers: { main: () => fake.driver("main") },
		});
		fake.reply("direct");
		expect((await polaris.chat(ask())).text).toBe("direct");
		expect(fake.pending).toBe(0);
	});
});
