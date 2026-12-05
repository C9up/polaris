/**
 * A budget store in Redis, shared by every instance that talks to the same
 * server: what one instance reserves, the others see at once.
 *
 * Spend is kept as an integer count of billionths of the pricing currency, so
 * that Redis adds it with `INCRBY`, exactly and atomically, where
 * `INCRBYFLOAT` would add binary floats. A key's expiry is set in the same
 * `MULTI` as the addition: a key is never left without one by a process that
 * died between the two.
 */

import { decimal } from "@c9up/atom";
import type { BudgetStore } from "./budget.js";

/** The commands of a `MULTI` the store queues. */
export interface RedisBudgetTransaction {
	incrby(key: string, increment: string): RedisBudgetTransaction;
	pexpireat(key: string, unixTimeMilliseconds: number): RedisBudgetTransaction;
	exec(): Promise<[error: Error | null, result: unknown][] | null>;
}

/**
 * What the store needs of a Redis client: an ioredis client and a
 * `@c9up/quasar` connection both fit as they are.
 */
export interface RedisBudgetClient {
	multi(): RedisBudgetTransaction;
}

export interface RedisBudgetStoreOptions {
	/** Put before every key, to share one database with others. Default: `polaris:budget:`. */
	readonly prefix?: string;
}

/** Spend is counted in billionths of the currency. */
const DECIMALS = 9;
const UNIT = "1000000000";
const STEP = "0.000000001";

/**
 * A budget store in Redis, for budgets shared by several instances:
 *
 *   budget: { limit, period: 'month', store: redisBudgetStore(() => redis.connection()) }
 *
 * `client` is the client, or a function that answers it, called on each
 * addition: a config file read before the Redis connections are booted can
 * then name one.
 *
 * Amounts are rounded to nine decimals (half away from zero, so a release
 * cancels its reservation exactly), and a key counts exactly up to about nine
 * million units of the currency. The store declares those nine decimals: a
 * reservation rounds its estimate and the final cost to them once each, so a
 * request leaves exactly its rounded cost in the key.
 */
export function redisBudgetStore(
	client: RedisBudgetClient | (() => RedisBudgetClient),
	options: RedisBudgetStoreOptions = {},
): BudgetStore {
	const prefix = options.prefix ?? "polaris:budget:";
	return {
		decimals: DECIMALS,
		async add(key, amount, expiresAt) {
			const name = prefix + key;
			const increment = decimal(amount).times(UNIT).toFixed(0, "half-up");
			const redis = typeof client === "function" ? client() : client;
			let transaction = redis.multi().incrby(name, increment);
			if (expiresAt !== undefined)
				transaction = transaction.pexpireat(name, expiresAt);
			const replies = await transaction.exec();
			if (replies === null) {
				throw new Error(
					`[polaris] the budget transaction on '${name}' was aborted`,
				);
			}
			const [error, total] = replies[0] ?? [null, undefined];
			if (error !== null) throw error;
			if (typeof total !== "number" || !Number.isSafeInteger(total)) {
				throw new Error(
					`[polaris] the spend under '${name}' is past what a budget counts exactly`,
				);
			}
			return decimal(total).times(STEP).toString();
		},
	};
}
