import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BudgetStore,
	memoryBudgetStore,
	periodKey,
} from "../src/budget.js";
import * as errors from "../src/errors.js";
import type { ExchangeEntry } from "../src/log.js";
import { Polaris } from "../src/Polaris.js";
import { providers } from "../src/providers.js";
import { createResponse } from "../src/response.js";
import type {
	ChatResponse,
	PolarisConfig,
	ProviderFactory,
	Transport,
	Usage,
} from "../src/types.js";
import {
	ask,
	type DriverSpec,
	makeDriver,
	rejection,
	waitForAbort,
} from "./helpers.js";

const pricing = {
	currency: "CHF",
	models: {
		"test-model": { input: "3", output: "15", cacheRead: "0.3" },
		"embed-model": { input: "0.02" },
	},
};

const usage: Usage = {
	inputTokens: 1_000,
	outputTokens: 500,
	cacheReadTokens: 2_000,
	cacheWriteTokens: 100,
};

function answer(over: Partial<Usage> = {}): ChatResponse {
	return createResponse({
		id: "r",
		provider: "test",
		model: "test-model",
		content: [{ type: "text", text: "ok" }],
		stopReason: "end",
		usage: { ...usage, ...over },
	});
}

function manager(
	spec: DriverSpec = {},
	config: Omit<
		PolarisConfig<Record<string, ProviderFactory>>,
		"providers" | "default"
	> = {},
) {
	return new Polaris({
		default: "main",
		providers: {
			main: () =>
				makeDriver({
					defaults: {
						model: "test-model",
						maxTokens: 1_000,
						streamMaxTokens: 1_000,
						embeddingModel: "embed-model",
					},
					chat: async () => answer(),
					...spec,
				}),
		},
		pricing,
		...config,
	});
}

/** A store that records every addition, around the in-memory one. */
function recording(): BudgetStore & {
	totals: Map<string, string>;
	moves: string[];
	expiries: Map<string, number | undefined>;
} {
	const inner = memoryBudgetStore();
	const totals = new Map<string, string>();
	const moves: string[] = [];
	const expiries = new Map<string, number | undefined>();
	return {
		totals,
		moves,
		expiries,
		async add(key, amount, expiresAt) {
			moves.push(amount);
			expiries.set(key, expiresAt);
			const total = await inner.add(key, amount, expiresAt);
			totals.set(key, total);
			return total;
		},
	};
}

describe("cost", () => {
	it("puts the exact cost on a response, each token count at its own price", async () => {
		const response = await manager().chat(ask());
		// 1000 × 3 + 500 × 15 + 2000 × 0.3 + 100 × 3 (cache writes at the input price), per million.
		expect(response.cost).toEqual({ amount: "0.0114", currency: "CHF" });
	});

	it("puts no cost on a response whose model has no price", async () => {
		const polaris = manager(
			{ chat: async () => ({ ...answer(), model: "unpriced" }) },
			{ pricing: { currency: "CHF", models: {} } },
		);
		expect((await polaris.chat(ask())).cost).toBeUndefined();
	});

	it("prices embeddings, and adds up a tool run's cost", async () => {
		const polaris = manager({
			embed: async () => ({
				provider: "test",
				model: "embed-model",
				dimensions: 1,
				vectors: [new Float32Array([1])],
				usage: { inputTokens: 50_000 },
			}),
		});
		expect((await polaris.embed({ inputs: ["x"] })).cost).toEqual({
			amount: "0.001",
			currency: "CHF",
		});

		const run = await manager().run({ ...ask(), tools: [] });
		expect(run.cost).toEqual({ amount: "0.0114", currency: "CHF" });
	});

	it.each([
		[{ currency: "", models: {} }, /pricing.currency is required/],
		[
			{ currency: "CHF", models: { m: { input: "cheap" } } },
			/pricing.models\['m'\].input must be a non-negative decimal/,
		],
		[{ currency: "CHF", models: { m: { input: "-1" } } }, /non-negative/],
	])("refuses the price table %j", (bad, message) => {
		expect(() => manager({}, { pricing: bad })).toThrow(message);
	});

	it("refuses a budget without a price table", () => {
		expect(
			() =>
				new Polaris({
					providers: { main: () => makeDriver() },
					budget: { limit: {} },
				}),
		).toThrow(/a `budget` needs a `pricing` table/);
	});
});

describe("budget", () => {
	it("refuses a request over its own maxCost before any network call", async () => {
		const fetch = vi.fn<Transport>(async () => new Response("{}"));
		const polaris = new Polaris({
			providers: {
				main: providers.openaiCompatible({
					baseURL: "https://llm.test/v1",
					model: "test-model",
					maxTokens: 4_000,
				}),
			},
			pricing,
			fetch,
		});
		// 4000 output tokens alone cost 0.06 at 15 per million.
		const error = await rejection(
			polaris.use("main").chat(ask(), { maxCost: "0.01" }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_BUDGET_EXCEEDED);
		expect(error).toHaveProperty("status", 429);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("refuses a request its scope cannot afford before any network call, and keeps counting real costs", async () => {
		const store = recording();
		const chat = vi.fn(async () => answer());
		// Each request reserves about 0.0150 (1000 output tokens at 15) and really costs 0.0114.
		const polaris = manager(
			{ chat },
			{ budget: { limit: { "user:1": "0.035" }, store } },
		);

		await polaris.chat(ask(), { scope: "user:1" });
		await polaris.chat(ask(), { scope: "user:1" });
		expect(store.totals.get("user:1")).toBe("0.0228");

		await expect(polaris.chat(ask(), { scope: "user:1" })).rejects.toThrow(
			/the budget of user:1 \(0.035\)/,
		);
		expect(chat).toHaveBeenCalledTimes(2);
		expect(store.totals.get("user:1")).toBe("0.0228");
	});

	it("lets only what fits through when requests of one scope arrive together", async () => {
		const store = recording();
		const chat = vi.fn(async () => answer());
		const polaris = manager(
			{ chat },
			{ budget: { limit: () => "0.02", store } },
		);
		const outcomes = await Promise.allSettled([
			polaris.chat(ask(), { scope: "tenant:7" }),
			polaris.chat(ask(), { scope: "tenant:7" }),
		]);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(chat).toHaveBeenCalledTimes(1);
	});

	it("gives a failed request's reservation back", async () => {
		const store = recording();
		const polaris = manager(
			{
				chat: async () => {
					throw new errors.E_POLARIS_PROVIDER_UNAVAILABLE(["test", "down"]);
				},
			},
			{ budget: { limit: { s: "1" }, store } },
		);
		await expect(polaris.chat(ask(), { scope: "s" })).rejects.toThrow();
		expect(Number(store.totals.get("s"))).toBe(0);
	});

	it("keeps the estimate of a stream the consumer left after it started: the provider may bill it", async () => {
		const store = recording();
		const polaris = manager(
			{
				async *stream(_request, call) {
					yield { type: "text", text: "first" };
					await waitForAbort(call.signal);
				},
			},
			{ budget: { limit: { s: "1" }, store } },
		);
		for await (const event of polaris.stream(ask(), { scope: "s" })) {
			expect(event.type).toBe("text");
			break;
		}
		expect(store.totals.get("s")).toBe(store.moves[0]);
		expect(Number(store.moves[0])).toBeGreaterThan(0);
	});

	it("puts the cost on a stream's final response, and settles it", async () => {
		const store = recording();
		const polaris = manager(
			{
				async *stream() {
					yield { type: "done", response: answer() };
				},
			},
			{ budget: { limit: { s: "1" }, store } },
		);
		const events = [];
		for await (const event of polaris.stream(ask(), { scope: "s" }))
			events.push(event);
		const done = events.at(-1);
		expect(done?.type === "done" ? done.response.cost?.amount : undefined).toBe(
			"0.0114",
		);
		expect(store.totals.get("s")).toBe("0.0114");
	});

	it("keeps the estimate of a request whose provider reported no usage, so the scope still fills up", async () => {
		const store = recording();
		const chat = vi.fn(async () =>
			createResponse({
				id: "r",
				provider: "test",
				model: "test-model",
				content: [{ type: "text", text: "ok" }],
				stopReason: "end",
			}),
		);
		const polaris = manager(
			{ chat },
			{ budget: { limit: { s: "0.035" }, store } },
		);
		const first = await polaris.chat(ask(), { scope: "s" });
		expect(first.usageUnknown).toBe(true);
		expect(first.cost).toBeUndefined();
		await polaris.chat(ask(), { scope: "s" });
		// Each call keeps its whole reservation, not the 0 its missing usage reads as.
		expect(store.totals.get("s")).toBe(String(Number(store.moves[0]) * 2));
		await expect(polaris.chat(ask(), { scope: "s" })).rejects.toThrow(
			errors.E_POLARIS_BUDGET_EXCEEDED,
		);
		expect(chat).toHaveBeenCalledTimes(2);
	});

	it.each([
		[
			"a count createResponse marked",
			() => answer({ inputTokens: -1_000_000 }),
		],
		[
			"a count a driver put on its response by hand",
			(): ChatResponse => ({
				...answer(),
				usage: { ...usage, outputTokens: -1_000_000 },
			}),
		],
		["a fractional count", () => answer({ outputTokens: 0.5 })],
	])(
		"does not credit the budget back for a negative or impossible usage: %s",
		async (_case, reply) => {
			const store = recording();
			const polaris = manager(
				{ chat: async () => reply() },
				{ budget: { limit: { s: "1" }, store } },
			);
			const response = await polaris.chat(ask(), { scope: "s" });
			expect(response.cost).toBeUndefined();
			expect(store.moves).toHaveLength(1);
			expect(Number(store.totals.get("s"))).toBeGreaterThan(0);
		},
	);

	it("puts no cost on a tool run with a step of unknown usage, and says so", async () => {
		const polaris = manager({
			chat: async () => answer({ outputTokens: -1 }),
		});
		const run = await polaris.run({ ...ask(), tools: [] });
		expect(run.usageUnknown).toBe(true);
		expect(run.cost).toBeUndefined();
	});

	it("keeps the estimate of an embedding whose provider reported no usage", async () => {
		const store = recording();
		const polaris = manager(
			{
				embed: async () => ({
					provider: "test",
					model: "embed-model",
					dimensions: 1,
					vectors: [new Float32Array([1])],
					usage: { inputTokens: 0 },
					usageUnknown: true,
				}),
			},
			{ budget: { limit: { s: "1" }, store } },
		);
		const response = await polaris.embed({ inputs: ["x"] }, { scope: "s" });
		expect(response.cost).toBeUndefined();
		expect(store.moves).toHaveLength(1);
		expect(Number(store.totals.get("s"))).toBeGreaterThan(0);
	});

	it("refuses to keep a budget for a model it has no price for", async () => {
		const chat = vi.fn(async () => answer());
		const polaris = manager({ chat }, { budget: { limit: { s: "1" } } });
		await expect(
			polaris.chat({ ...ask(), model: "mystery" }, { scope: "s" }),
		).rejects.toThrow(errors.E_POLARIS_UNKNOWN_PRICE);
		expect(chat).not.toHaveBeenCalled();
	});

	it("refuses a scope when the config has no budget", async () => {
		await expect(manager().chat(ask(), { scope: "s" })).rejects.toThrow(
			/declares no `budget`/,
		);
	});

	it("needs an output limit to estimate a request from a driver with no default", async () => {
		const polaris = manager(
			{ defaults: { model: "test-model" } },
			{ budget: { limit: { s: "1" } } },
		);
		await expect(polaris.chat(ask(), { scope: "s" })).rejects.toThrow(
			/set `maxTokens`/,
		);
		await expect(
			polaris.chat({ ...ask(), maxTokens: 100 }, { scope: "s" }),
		).resolves.toBeDefined();
	});
});

describe("estimates", () => {
	it("counts images, tools, tool results and the output schema in a request's estimate", async () => {
		const plain = manager();
		const rich: Parameters<typeof plain.chat>[0] = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Look." },
						{ type: "image", mediaType: "image/png", data: "AA==" },
					],
				},
				{
					role: "assistant",
					content: [
						{
							type: "tool_call",
							id: "c",
							name: "lookup",
							input: { canton: "GE" },
						},
					],
				},
				{
					role: "user",
					content: [{ type: "tool_result", toolCallId: "c", content: "4.5%" }],
				},
			],
			tools: [
				{
					name: "lookup",
					description: "Find a rule",
					inputSchema: { type: "object" },
				},
			],
			output: { name: "o", schema: { type: "object" } },
		};
		// The text alone fits in 0.0151; one image (1600 tokens at 3) does not.
		await expect(
			plain.chat({ ...ask("Look."), maxTokens: 1_000 }, { maxCost: "0.0151" }),
		).resolves.toBeDefined();
		await expect(
			plain.chat({ ...rich, maxTokens: 1_000 }, { maxCost: "0.0151" }),
		).rejects.toThrow(errors.E_POLARIS_BUDGET_EXCEEDED);
	});

	it("counts a cached request's input at the cache write price when it is higher", async () => {
		// 300 characters are 100 input tokens; one output token costs 0.000015.
		const request = { ...ask("x".repeat(300)), maxTokens: 1 };
		const at = (cacheWrite: string) =>
			manager(
				{},
				{
					pricing: {
						currency: "CHF",
						models: { "test-model": { input: "3", output: "15", cacheWrite } },
					},
				},
			);
		// At the input price, 0.000315; written to the cache at 6, 0.000615.
		await expect(
			at("6").chat(request, { maxCost: "0.0004" }),
		).resolves.toBeDefined();
		await expect(
			at("6").chat({ ...request, cache: true }, { maxCost: "0.0004" }),
		).rejects.toThrow(errors.E_POLARIS_BUDGET_EXCEEDED);
		// A cache write cheaper than the input price does not lower the estimate.
		await expect(
			at("1").chat({ ...request, cache: true }, { maxCost: "0.0002" }),
		).rejects.toThrow(errors.E_POLARIS_BUDGET_EXCEEDED);
	});

	it("keeps an embedding request to its scope's budget", async () => {
		const embed = vi.fn(async () => ({
			provider: "test",
			model: "embed-model",
			dimensions: 1,
			vectors: [new Float32Array([1])],
			usage: { inputTokens: 1 },
		}));
		const polaris = manager(
			{ embed },
			{ budget: { limit: { s: "0.000001" } } },
		);
		await expect(
			polaris.embed({ inputs: ["x".repeat(3_000)] }, { scope: "s" }),
		).rejects.toThrow(errors.E_POLARIS_BUDGET_EXCEEDED);
		expect(embed).not.toHaveBeenCalled();
	});

	it("neither refuses nor counts a scope that has no limit", async () => {
		const store = recording();
		const polaris = manager({}, { budget: { limit: { other: "0" }, store } });
		await expect(polaris.chat(ask(), { scope: "free" })).resolves.toBeDefined();
		expect(store.moves).toEqual([]);
	});
});

describe("budget periods", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("names a period's key, and keeps it a day past the period's end", () => {
		const day = 24 * 60 * 60 * 1000;
		const late = Date.UTC(2026, 11, 31, 23, 59);
		expect(periodKey("user:1", "month", late)).toEqual({
			key: "user:1@2026-12",
			expiresAt: Date.UTC(2027, 0, 1) + day,
		});
		expect(periodKey("user:1", "day", late)).toEqual({
			key: "user:1@2026-12-31",
			expiresAt: Date.UTC(2027, 0, 1) + day,
		});
		expect(periodKey("user:1", "day", Date.UTC(2027, 1, 3, 8))).toEqual({
			key: "user:1@2027-02-03",
			expiresAt: Date.UTC(2027, 1, 4) + day,
		});
		expect(periodKey("user:1", undefined, late)).toEqual({ key: "user:1" });
	});

	it("counts a monthly limit from the start of the month, and from zero on the next", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 11, 4, 12));
		const store = recording();
		const chat = vi.fn(async () => answer());
		const polaris = manager(
			{ chat },
			{ budget: { limit: () => "0.035", period: "month", store } },
		);

		await polaris.chat(ask(), { scope: "user:1" });
		await polaris.chat(ask(), { scope: "user:1" });
		await expect(polaris.chat(ask(), { scope: "user:1" })).rejects.toThrow(
			errors.E_POLARIS_BUDGET_EXCEEDED,
		);
		expect(store.totals.get("user:1@2026-12")).toBe("0.0228");
		expect(store.expiries.get("user:1@2026-12")).toBe(Date.UTC(2027, 0, 2));

		vi.setSystemTime(Date.UTC(2027, 0, 1, 0, 0, 1));
		await polaris.chat(ask(), { scope: "user:1" });
		expect(store.totals.get("user:1@2027-01")).toBe("0.0114");
		expect(chat).toHaveBeenCalledTimes(3);
	});

	it("settles a request into the day it reserved on, even after midnight", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 11, 4, 23, 59, 59));
		const store = recording();
		const polaris = manager(
			{
				chat: async () => {
					vi.setSystemTime(Date.UTC(2026, 11, 5, 0, 0, 1));
					return answer();
				},
			},
			{ budget: { limit: { s: "1" }, period: "day", store } },
		);
		await polaris.chat(ask(), { scope: "s" });
		expect(store.totals.get("s@2026-12-04")).toBe("0.0114");
		expect(store.totals.has("s@2026-12-05")).toBe(false);
	});

	it("does not hold a dead reservation past its period", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 11, 4, 12));
		const store = memoryBudgetStore();
		// A process that reserved and died: the estimate is never settled.
		const dead = manager(
			{ chat: () => new Promise<never>(() => undefined) },
			{ budget: { limit: { s: "0.02" }, period: "day", store } },
		);
		void dead.chat(ask(), { scope: "s" });
		await vi.waitFor(async () =>
			expect(Number(await store.add("s@2026-12-04", "0"))).toBeGreaterThan(0),
		);

		const alive = manager(
			{},
			{ budget: { limit: { s: "0.02" }, period: "day", store } },
		);
		await expect(alive.chat(ask(), { scope: "s" })).rejects.toThrow(
			errors.E_POLARIS_BUDGET_EXCEEDED,
		);
		vi.setSystemTime(Date.UTC(2026, 11, 5, 0, 0, 1));
		await expect(alive.chat(ask(), { scope: "s" })).resolves.toBeDefined();
	});

	it("drops a key from memory once it expires", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(1_000);
		const store = memoryBudgetStore();
		await store.add("old", "5", 2_000);
		await store.add("later", "1", 9_000);
		await store.add("kept", "2");
		vi.setSystemTime(2_000);
		await store.add("other", "1", 3_000);
		expect(await store.add("old", "0")).toBe("0");
		expect(await store.add("later", "0", 9_000)).toBe("1");
		expect(await store.add("kept", "0")).toBe("2");
	});

	it("refuses a period it does not know", () => {
		expect(() =>
			manager(
				{},
				{
					budget: {
						limit: {},
						period: "week" as unknown as "day",
					},
				},
			),
		).toThrow(/budget.period must be 'day' or 'month'/);
	});
});

describe("exchange log", () => {
	const KEY = "sk-account-0001-secret";

	it("logs each exchange without its content, and never the call's key", async () => {
		const entries: ExchangeEntry[] = [];
		await manager(
			{},
			{ log: { handler: (entry) => void entries.push(entry) } },
		).chat(
			{ ...ask("my AVS number is 756.1234.5678.97") },
			{ apiKey: KEY, scope: undefined },
		);
		const [entry] = entries;
		expect(entry).toMatchObject({
			provider: "test",
			model: "test-model",
			operation: "chat",
			status: "ok",
			stopReason: "end",
			responseId: "r",
			usage,
			cost: { amount: "0.0114", currency: "CHF" },
		});
		expect(typeof entry?.durationMs).toBe("number");
		const written = JSON.stringify(entries);
		expect(written).not.toContain("756.1234");
		expect(written).not.toContain(KEY);
	});

	it("puts the content in with content: true, through the redaction first", async () => {
		const entries: ExchangeEntry[] = [];
		const redact = vi.fn(
			(entry: ExchangeEntry): ExchangeEntry => ({
				...entry,
				request: undefined,
			}),
		);
		await manager(
			{},
			{
				log: {
					content: true,
					redact,
					handler: (entry) => void entries.push(entry),
				},
			},
		).chat(ask("hello"));
		expect(redact).toHaveBeenCalledWith(
			expect.objectContaining({
				request: expect.objectContaining({ messages: expect.any(Array) }),
			}),
		);
		expect(entries[0]?.request).toBeUndefined();
		expect(entries[0]?.response).toMatchObject({ text: "ok" });
	});

	it("logs a failure with its code, and a log that throws does not fail the call", async () => {
		const entries: ExchangeEntry[] = [];
		const failing = manager(
			{
				chat: async () => {
					throw new errors.E_POLARIS_RATE_LIMITED(["test", "slow"]);
				},
			},
			{ log: { handler: (entry) => void entries.push(entry) } },
		);
		await expect(failing.chat(ask())).rejects.toThrow();
		expect(entries[0]).toMatchObject({
			status: "error",
			errorCode: "E_POLARIS_RATE_LIMITED",
		});

		const broken = manager(
			{},
			{
				log: {
					handler: () => {
						throw new Error("disk full");
					},
				},
			},
		);
		await expect(broken.chat(ask())).resolves.toMatchObject({ text: "ok" });
	});
});
