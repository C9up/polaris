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

import { add, exceeds, isZero, subtract } from "./cost.js";
import { E_POLARIS_BUDGET_EXCEEDED } from "./errors.js";

/**
 * Where spend is kept. `add` must be atomic (a Redis `INCRBYFLOAT`, an SQL
 * `UPDATE … SET spent = spent + ?`): it is what reservations rely on.
 */
export interface BudgetStore {
	/** Add `amount` (a decimal string, possibly negative) to `scope`, and answer the new total. */
	add(scope: string, amount: string): Promise<string>;
}

export interface BudgetConfig {
	/** The limit of a scope, as a decimal string in the pricing currency; `undefined` for none. */
	readonly limit:
		| { readonly [scope: string]: string }
		| ((scope: string) => string | undefined | Promise<string | undefined>);
	/** Where spend is kept. Default: in memory, for one process and its lifetime. */
	readonly store?: BudgetStore;
}

/** A spend store in memory: one process, lost on restart. For tests and a single instance. */
export function memoryBudgetStore(): BudgetStore {
	const spent = new Map<string, string>();
	return {
		async add(scope, amount) {
			const total = add(spent.get(scope) ?? "0", amount);
			spent.set(scope, total);
			return total;
		},
	};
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
 * Reserve `estimate` on `scope`, or refuse with `E_POLARIS_BUDGET_EXCEEDED`
 * when that would go past `limit`. With no limit, nothing is reserved.
 */
export async function reserve(
	store: BudgetStore,
	scope: string,
	limit: string | undefined,
	estimate: string,
): Promise<Reservation> {
	if (limit === undefined) return NOTHING;
	const total = await store.add(scope, estimate);
	if (exceeds(total, limit)) {
		await store.add(scope, `-${estimate}`);
		throw new E_POLARIS_BUDGET_EXCEEDED([scope, limit]);
	}
	let open = true;
	return {
		async settle(cost) {
			if (!open) return;
			open = false;
			const difference = subtract(cost, estimate);
			if (!isZero(difference)) await store.add(scope, difference);
		},
		async release() {
			if (!open) return;
			open = false;
			await store.add(scope, `-${estimate}`);
		},
	};
}
