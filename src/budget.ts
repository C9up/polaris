/**
 * Spending limits per scope (a user, a tenant), enforced before a request is
 * sent.
 *
 * A request reserves its estimated cost first: the reservation is added to
 * the scope's spend, and if the total goes past the limit the reservation is
 * taken back and the request refused, before anything leaves the server.
 * Once the reply is in, the reservation is replaced by the real cost.
 * Reserving rather than reading the spend is what keeps two requests sent at
 * the same moment from passing the limit together.
 */

import { decimal } from "@c9up/atom";
import { add, exceeds, isZero, subtract } from "./cost.js";
import {
	E_POLARIS_BUDGET_EXCEEDED,
	E_POLARIS_INVALID_CONFIG,
} from "./errors.js";

/**
 * Where spend is kept. `add` must be atomic (a Redis `INCRBY`, an SQL
 * `UPDATE … SET spent = spent + ?`): it is what reservations rely on.
 */
export interface BudgetStore {
	/**
	 * Add `amount` (a decimal string, possibly negative) to `key`, and answer
	 * the new total. `key` is the scope, followed by its period when the
	 * budget has one (`user:42@2026-12`). `expiresAt` (epoch milliseconds),
	 * given with a period, is when the key may be dropped: a store that keeps
	 * it for ever counts right, but grows with every period.
	 */
	add(key: string, amount: string, expiresAt?: number): Promise<string>;
	/**
	 * The decimals the store keeps, when it rounds what it adds (the Redis
	 * store keeps 9). A reservation then rounds its estimate and the final
	 * cost once each, half up, and moves the spend by their difference: what
	 * a request leaves in the store is its cost rounded once, whatever its
	 * estimate was. Rounding the estimate and the correction separately would
	 * not add up, and could undercount the spend. Leave it out for a store
	 * that keeps every decimal.
	 */
	readonly decimals?: number;
}

/** How long spend counts before it starts again at zero, in UTC. */
export type BudgetPeriod = "day" | "month";

export interface BudgetConfig {
	/** The limit of a scope, as a decimal string in the pricing currency; `undefined` for none. */
	readonly limit:
		| { readonly [scope: string]: string }
		| ((scope: string) => string | undefined | Promise<string | undefined>);
	/**
	 * Count spend per day or per month (UTC), from zero at the start of each.
	 * Default: no period, spend counts for as long as the store keeps it.
	 */
	readonly period?: BudgetPeriod;
	/** Where spend is kept. Default: in memory, for one process and its lifetime. */
	readonly store?: BudgetStore;
}

/** A spend store in memory: one process, lost on restart. For tests and a single instance. */
export function memoryBudgetStore(): BudgetStore {
	const spent = new Map<string, { total: string; expiresAt?: number }>();
	// Expired keys are swept at most once per expiry passed, not on every add.
	let nextSweep = Number.POSITIVE_INFINITY;
	return {
		async add(key, amount, expiresAt) {
			const now = Date.now();
			if (now >= nextSweep) {
				nextSweep = Number.POSITIVE_INFINITY;
				for (const [name, entry] of spent) {
					if (entry.expiresAt === undefined) continue;
					if (entry.expiresAt <= now) spent.delete(name);
					else nextSweep = Math.min(nextSweep, entry.expiresAt);
				}
			}
			const total = add(spent.get(key)?.total ?? "0", amount);
			spent.set(key, {
				total,
				...(expiresAt !== undefined ? { expiresAt } : {}),
			});
			if (expiresAt !== undefined) nextSweep = Math.min(nextSweep, expiresAt);
			return total;
		},
	};
}

/**
 * How long a period's spend is kept after the period ends: long enough for a
 * request sent just before midnight to settle into the period it reserved on.
 */
const GRACE_MS = 24 * 60 * 60 * 1000;

/** The key a scope's spend is kept under at `now`, and when that key may go. */
export function periodKey(
	scope: string,
	period: BudgetPeriod | undefined,
	now: number = Date.now(),
): { readonly key: string; readonly expiresAt?: number } {
	if (period === undefined) return { key: scope };
	const date = new Date(now);
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth();
	const day = date.getUTCDate();
	const pad = (value: number) => String(value).padStart(2, "0");
	const label =
		period === "month"
			? `${year}-${pad(month + 1)}`
			: `${year}-${pad(month + 1)}-${pad(day)}`;
	const end =
		period === "month"
			? Date.UTC(year, month + 1, 1)
			: Date.UTC(year, month, day + 1);
	return { key: `${scope}@${label}`, expiresAt: end + GRACE_MS };
}

/** What a reservation hands back to settle it. */
export interface Reservation {
	/** Replace the reservation by what the request really cost. */
	settle(cost: string): Promise<void>;
	/** Take the whole reservation back (the request was never answered). */
	release(): Promise<void>;
}

const NOTHING: Reservation = {
	settle: async () => undefined,
	release: async () => undefined,
};

/** Resolve the limit of `scope`. */
export async function limitOf(
	config: BudgetConfig,
	scope: string,
): Promise<string | undefined> {
	return typeof config.limit === "function"
		? config.limit(scope)
		: Object.hasOwn(config.limit, scope)
			? config.limit[scope]
			: undefined;
}

/**
 * Reserve `estimate` on `scope` for the current `period`, or refuse with
 * `E_POLARIS_BUDGET_EXCEEDED` when that would go past `limit`. With no limit,
 * nothing is reserved.
 *
 * The reservation keeps the key of the period it was made in: settled after
 * midnight, it still lands on the day it counted against, and a reservation
 * whose process died never settles but goes with its period's key.
 */
export async function reserve(
	store: BudgetStore,
	scope: string,
	limit: string | undefined,
	estimate: string,
	period?: BudgetPeriod,
): Promise<Reservation> {
	if (limit === undefined) return NOTHING;
	const round = rounding(store.decimals);
	const reserved = round(estimate);
	const { key, expiresAt } = periodKey(scope, period);
	const move = (amount: string) =>
		expiresAt === undefined
			? store.add(key, amount)
			: store.add(key, amount, expiresAt);
	const total = await move(reserved);
	if (exceeds(total, limit)) {
		await move(negate(reserved));
		throw new E_POLARIS_BUDGET_EXCEEDED([scope, limit]);
	}
	let open = true;
	return {
		async settle(cost) {
			if (!open) return;
			open = false;
			const difference = subtract(round(cost), reserved);
			if (!isZero(difference)) await move(difference);
		},
		async release() {
			if (!open) return;
			open = false;
			await move(negate(reserved));
		},
	};
}

/** Round an amount to the decimals a store keeps, or leave it as it is. */
function rounding(decimals: number | undefined): (amount: string) => string {
	if (decimals === undefined) return (amount) => amount;
	if (!Number.isSafeInteger(decimals) || decimals < 0) {
		throw new E_POLARIS_INVALID_CONFIG([
			"budget.store.decimals must be a non-negative integer",
		]);
	}
	return (amount) => decimal(amount).toFixed(decimals, "half-up");
}

function negate(amount: string): string {
	return subtract("0", amount);
}
