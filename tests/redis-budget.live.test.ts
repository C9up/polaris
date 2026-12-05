/**
 * The Redis budget store against a real server, gated on `REDIS_TEST_URL`.
 *
 * What a budget shared by several instances rests on is the server adding
 * atomically, and a fake cannot show that. Without `REDIS_TEST_URL` the suite
 * is skipped, locally only: on CI, or with a URL nothing answers, the file
 * fails instead.
 */
import { randomUUID } from "node:crypto";
import { QuasarManager } from "@c9up/quasar";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type BudgetStore, reserve } from "../src/budget.js";
import { errors } from "../src/index.js";
import { Polaris } from "../src/Polaris.js";
import { redisBudgetStore } from "../src/redis-budget.js";
import { createResponse } from "../src/response.js";
import { ask, makeDriver } from "./helpers.js";

const url = process.env.REDIS_TEST_URL ?? "";

function connect() {
	return new QuasarManager({
		connection: "main" as const,
		// Fail fast instead of letting ioredis retry a dead port forever.
		connections: { main: { url, lazyConnect: true, maxRetriesPerRequest: 1 } },
	});
}

async function serverAnswers(): Promise<boolean> {
	const probe = connect();
	try {
		await probe.connection().ping();
		return true;
	} catch {
		return false;
	} finally {
		await probe.disconnect("main");
	}
}

const live = url ? await serverAnswers() : false;
// Set means meant, and CI always sets it.
if ((url !== "" || process.env.CI === "true") && !live) {
	throw new Error(
		url === ""
			? "REDIS_TEST_URL is not set on CI: refusing to skip the live-Redis suite."
			: `REDIS_TEST_URL is set (${url}) but no server answers: refusing to skip the live-Redis suite.`,
	);
}

const pricing = {
	currency: "CHF",
	models: { "test-model": { input: "0", output: "10" } },
};

/** One instance of an application: its own socket, its own Polaris. */
function instance(
	store: BudgetStore,
	limit: string,
	chat: () => Promise<void>,
) {
	return new Polaris({
		default: "main",
		providers: {
			main: () =>
				makeDriver({
					// 1000 output tokens at 10 per million: every request reserves 0.01.
					defaults: {
						model: "test-model",
						maxTokens: 1_000,
						streamMaxTokens: 1_000,
					},
					chat: async () => {
						await chat();
						return createResponse({
							id: "r",
							provider: "test",
							model: "test-model",
							content: [{ type: "text", text: "ok" }],
							stopReason: "end",
							usage: {
								inputTokens: 0,
								outputTokens: 1_000,
								cacheReadTokens: 0,
								cacheWriteTokens: 0,
							},
						});
					},
				}),
		},
		pricing,
		budget: { limit: () => limit, period: "month", store },
	});
}

describe.skipIf(!live)("redisBudgetStore on a live Redis", () => {
	const first = connect();
	const second = connect();
	const prefix = `polaris-test:${randomUUID()}:`;

	afterAll(async () => {
		const keys = await first.connection().keys(`${prefix}*`);
		if (keys.length > 0) await first.connection().del(...keys);
		await first.disconnect("main");
		await second.disconnect("main");
	});

	it("lets two instances, racing on one scope, spend no more than its limit together", async () => {
		// A quasar connection on one side, the raw ioredis client on the other:
		// both fit the store as they are.
		const stores = [
			redisBudgetStore(first.connection(), { prefix }),
			redisBudgetStore(second.connection().ioConnection, { prefix }),
		];
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Every answered request waits, so no reservation settles while the
		// others race: what is reserved stays reserved.
		const chat = vi.fn(() => held);
		const apps = stores.map((store) => instance(store, "0.05", chat));

		const settled = Promise.allSettled(
			Array.from({ length: 40 }, (_, index) =>
				apps[index % 2]?.chat(ask(), { scope: "user:1" }),
			),
		);
		await vi.waitFor(() => expect(chat.mock.calls.length).toBeGreaterThan(0));
		// Give the losers time to be refused before the winners settle.
		await new Promise((resolve) => setTimeout(resolve, 200));
		release();
		const outcomes = await settled;

		const answered = outcomes.filter((o) => o.status === "fulfilled").length;
		expect(answered).toBeGreaterThan(0);
		expect(answered).toBeLessThanOrEqual(5);
		expect(chat).toHaveBeenCalledTimes(answered);
		for (const outcome of outcomes) {
			if (outcome.status === "rejected")
				expect(outcome.reason).toBeInstanceOf(errors.E_POLARIS_BUDGET_EXCEEDED);
		}
		const [key] = await first.connection().keys(`${prefix}user:1@*`);
		expect(key).toBeDefined();
		const spent = Number(await first.connection().get(key ?? "")) / 1e9;
		expect(spent).toBeCloseTo(answered * 0.01, 9);
	});

	it("leaves a settled request's cost rounded once in the key", async () => {
		const store = redisBudgetStore(first.connection(), { prefix });
		for (let i = 0; i < 10; i++) {
			const reservation = await reserve(store, "rounding", "1", "0.0000000011");
			await reservation.settle("0.0000000006");
		}
		expect(await first.connection().get(`${prefix}rounding`)).toBe("10");
	});

	it("sets a period's expiry on its key", async () => {
		const store = redisBudgetStore(first.connection(), { prefix });
		const expiresAt = Date.now() + 60_000;
		expect(await store.add("expiring", "0.25", expiresAt)).toBe("0.25");
		const left = await first.connection().pttl(`${prefix}expiring`);
		expect(left).toBeGreaterThan(50_000);
		expect(left).toBeLessThanOrEqual(60_000);
		expect(await store.add("expiring", "-0.25", expiresAt)).toBe("0");
	});
});
