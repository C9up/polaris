/**
 * Prices, budgets and the exchange log, around each provider call.
 *
 * Before the call: its price is found, the request's own ceiling (`maxCost`)
 * checked, and its estimated cost reserved on the scope's budget; a refusal
 * sends nothing. After it: the reservation is replaced by the real cost, the
 * cost is put on the response, and the exchange is logged.
 */

import {
	type BudgetConfig,
	type BudgetStore,
	limitOf,
	type Reservation,
	reserve,
} from "./budget.js";
import {
	add,
	type Cost,
	costOf,
	exceeds,
	type ModelPrice,
	type Pricing,
	priceFor,
} from "./cost.js";
import {
	E_POLARIS_BUDGET_EXCEEDED,
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_UNKNOWN_PRICE,
} from "./errors.js";
import {
	codeOf,
	type ExchangeEntry,
	type ExchangeLog,
	writeLog,
} from "./log.js";
import type {
	ChatRequest,
	ChatResponse,
	EmbedRequest,
	EmbedResponse,
	StopReason,
	Usage,
} from "./types.js";

export interface MeterConfig {
	readonly pricing?: Pricing;
	readonly budget?: BudgetConfig & { readonly store: BudgetStore };
	readonly log?: ExchangeLog;
}

/** What polaris needs to meter one call. */
export interface MeterInput {
	readonly operation: ExchangeEntry["operation"];
	readonly provider: string;
	readonly request: ChatRequest | EmbedRequest;
	/** The model the call is expected to run on: the request's, or the driver's default. */
	readonly model: string | undefined;
	/** Estimate the call's most expensive outcome at `price`, for a budget. */
	estimate(price: ModelPrice): string;
	readonly scope?: string;
	readonly maxCost?: string;
}

/** How a metered call ended. */
export interface MeterOutcome {
	readonly model: string;
	readonly usage: Usage;
	/**
	 * Whether the provider reported usage that can be priced. Without it the
	 * call has no cost, and its estimate stays on the budget: a missing count
	 * is not a free call.
	 */
	readonly usageKnown: boolean;
	readonly responseId?: string;
	readonly stopReason?: StopReason;
	readonly response: ChatResponse | EmbedResponse;
}

/** One metered call, opened before it is sent and closed once. */
export interface Ticket {
	/** The call answered: settle the budget, log, and answer its cost. */
	finish(outcome: MeterOutcome): Promise<Cost | undefined>;
	/**
	 * The call failed. `spent` says whether the provider may have billed it
	 * (a stream cut after it started): its estimate is then kept on the budget.
	 */
	fail(
		error: unknown,
		options: { cancelled: boolean; spent: boolean },
	): Promise<void>;
}

/** Open the meter of one call. Throws, before anything is sent, when its budget refuses it. */
export async function openTicket(
	config: MeterConfig,
	input: MeterInput,
): Promise<Ticket> {
	const started = Date.now();
	const price = priceFor(config.pricing, input.model);
	const limit =
		input.scope !== undefined && config.budget !== undefined
			? await limitOf(config.budget, input.scope)
			: undefined;
	if (input.scope !== undefined && config.budget === undefined) {
		throw new E_POLARIS_INVALID_REQUEST([
			"`scope` was given, but the config declares no `budget`",
		]);
	}

	let reservation: Reservation | undefined;
	if (limit !== undefined || input.maxCost !== undefined) {
		// A budget cannot be kept without knowing what the model costs: refuse
		// rather than let the call through unmetered.
		if (price === undefined) {
			throw new E_POLARIS_UNKNOWN_PRICE([input.model ?? "(no model)"]);
		}
		const estimate = input.estimate(price);
		if (input.maxCost !== undefined && exceeds(estimate, input.maxCost)) {
			throw new E_POLARIS_BUDGET_EXCEEDED(["this request", input.maxCost]);
		}
		if (input.scope !== undefined && config.budget !== undefined) {
			reservation = await reserve(
				config.budget.store,
				input.scope,
				limit,
				estimate,
				config.budget.period,
			);
		}
	}

	const entry = (status: ExchangeEntry["status"]): ExchangeEntry => ({
		provider: input.provider,
		model: input.model,
		operation: input.operation,
		status,
		durationMs: Date.now() - started,
		...(input.scope !== undefined ? { scope: input.scope } : {}),
	});

	return {
		async finish(outcome) {
			const answered = priceFor(config.pricing, outcome.model) ?? price;
			const amount =
				answered !== undefined && outcome.usageKnown
					? costOf(answered, outcome.usage)
					: undefined;
			const cost =
				amount !== undefined && config.pricing !== undefined
					? { amount, currency: config.pricing.currency }
					: undefined;
			// Without a price for the model that answered, or usage to price, the
			// estimate stays.
			if (reservation !== undefined && amount !== undefined) {
				await reservation.settle(amount);
			}
			await writeLog(
				config.log,
				{
					...entry("ok"),
					model: outcome.model,
					usage: outcome.usage,
					...(cost !== undefined ? { cost } : {}),
					...(outcome.responseId !== undefined
						? { responseId: outcome.responseId }
						: {}),
					...(outcome.stopReason !== undefined
						? { stopReason: outcome.stopReason }
						: {}),
				},
				{ request: input.request, response: outcome.response },
			);
			return cost;
		},
		async fail(error, options) {
			if (reservation !== undefined && !options.spent)
				await reservation.release();
			await writeLog(
				config.log,
				{
					...entry(options.cancelled ? "cancelled" : "error"),
					errorCode: codeOf(error),
				},
				{ request: input.request },
			);
		},
	};
}

/** Two costs added up, exactly, when both are known and in one currency. */
export function addCost(
	a: Cost | undefined,
	b: Cost | undefined,
): Cost | undefined {
	if (a === undefined) return b;
	if (b === undefined || a.currency !== b.currency) return a;
	return { amount: add(a.amount, b.amount), currency: a.currency };
}
