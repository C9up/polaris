/**
 * The Redis budget store against a scripted client: what it sends, and how it
 * reads the replies. The atomicity it relies on is checked against a real
 * server in `redis-budget.live.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
	type RedisBudgetClient,
	type RedisBudgetTransaction,
	redisBudgetStore,
} from "../src/redis-budget.js";

type Reply = [error: Error | null, result: unknown][] | null;

function scripted(reply: (commands: string[][]) => Reply): {
	client: RedisBudgetClient;
	sent: string[][][];
} {
	const sent: string[][][] = [];
	return {
		sent,
		client: {
			multi() {
				const commands: string[][] = [];
				const transaction: RedisBudgetTransaction = {
					incrby(key, increment) {
						commands.push(["incrby", key, increment]);
						return transaction;
					},
					pexpireat(key, at) {
						commands.push(["pexpireat", key, String(at)]);
						return transaction;
					},
					async exec() {
						sent.push(commands);
						return reply(commands);
					},
				};
				return transaction;
			},
		},
	};
}

describe("redisBudgetStore", () => {
	it("adds billionths with INCRBY and sets the expiry in the same MULTI", async () => {
		const { client, sent } = scripted(() => [
			[null, 1_500_000],
			[null, 1],
		]);
		const store = redisBudgetStore(client);
		expect(await store.add("user:1@2026-12", "0.0015", 1_800_000_000_000)).toBe(
			"0.0015",
		);
		expect(sent).toEqual([
			[
				["incrby", "polaris:budget:user:1@2026-12", "1500000"],
				["pexpireat", "polaris:budget:user:1@2026-12", "1800000000000"],
			],
		]);
	});

	it("rounds to billionths half away from zero, so a release cancels its reservation", async () => {
		const { client, sent } = scripted(() => [[null, 0]]);
		const store = redisBudgetStore(client, { prefix: "app:" });
		await store.add("s", "0.0000000015");
		await store.add("s", "-0.0000000015");
		expect(sent).toEqual([
			[["incrby", "app:s", "2"]],
			[["incrby", "app:s", "-2"]],
		]);
	});

	it("takes a function that answers the client, called on each addition", async () => {
		const { client, sent } = scripted(() => [[null, 1]]);
		let resolved = 0;
		const store = redisBudgetStore(() => {
			resolved += 1;
			return client;
		});
		expect(resolved).toBe(0);
		await store.add("s", "0.000000001");
		await store.add("s", "0");
		expect(resolved).toBe(2);
		expect(sent).toHaveLength(2);
	});

	it("answers a total that is not a whole number of units exactly", async () => {
		const { client } = scripted(() => [[null, -7]]);
		expect(await redisBudgetStore(client).add("s", "0")).toBe("-0.000000007");
	});

	it.each<[string, Reply, RegExp]>([
		["an aborted transaction", null, /was aborted/],
		["a command error", [[new Error("WRONGTYPE"), null]], /WRONGTYPE/],
		["an empty reply", [], /past what a budget counts exactly/],
		[
			"a total past 2^53",
			[[null, 2 ** 60]],
			/past what a budget counts exactly/,
		],
	])("refuses %s", async (_case, reply, message) => {
		const { client } = scripted(() => reply);
		await expect(redisBudgetStore(client).add("s", "1")).rejects.toThrow(
			message,
		);
	});
});
