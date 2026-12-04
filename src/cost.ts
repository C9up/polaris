/**
 * What a request costs, computed exactly (atom decimals, never floats), from
 * a price table the application declares.
 */

import { type Decimal, decimal } from "@c9up/atom";
import { E_POLARIS_INVALID_CONFIG } from "./errors.js";
import type { ChatRequest, EmbedRequest, Usage } from "./types.js";

/**
 * A model's prices, per million tokens, as decimal strings (`"4"`, `"0.40"`).
 * Cache prices default to the input price.
 */
export interface ModelPrice {
	readonly input: string;
	readonly output?: string;
	readonly cacheRead?: string;
	readonly cacheWrite?: string;
}

export interface Pricing {
	/** The currency every price is in, written on every cost: `USD`, `CHF`… */
	readonly currency: string;
	/** Prices by model id, as the provider names it in its responses. */
	readonly models: { readonly [model: string]: ModelPrice };
}

/** An amount of money, as an exact decimal string. */
export interface Cost {
	readonly amount: string;
	readonly currency: string;
}

const MILLION = 1_000_000;
/** Digits kept when a price per million is brought down to a token. */
const PRECISION = 18;
/** What an image weighs in an estimate, in input tokens. */
const IMAGE_TOKENS = 1_600;
/** Characters per token in an estimate: few, so the estimate errs high. */
const CHARS_PER_TOKEN = 3;

/** Check a price table once, at boot: every price a non-negative decimal. */
export function checkPricing(pricing: Pricing): void {
	if (typeof pricing.currency !== "string" || pricing.currency.trim() === "") {
		throw new E_POLARIS_INVALID_CONFIG(["pricing.currency is required"]);
	}
	for (const [model, price] of Object.entries(pricing.models)) {
		for (const [field, value] of Object.entries(price)) {
			if (value === undefined) continue;
			const parsed = typeof value === "string" ? safe(value) : undefined;
			if (parsed === undefined || parsed.isNegative()) {
				throw new E_POLARIS_INVALID_CONFIG([
					`pricing.models['${model}'].${field} must be a non-negative decimal string`,
				]);
			}
		}
	}
}

/** The price of `model`, if the table has one. */
export function priceFor(
	pricing: Pricing | undefined,
	model: string | undefined,
): ModelPrice | undefined {
	if (pricing === undefined || model === undefined) return undefined;
	return Object.hasOwn(pricing.models, model)
		? pricing.models[model]
		: undefined;
}

/** What `usage` cost at `price`. */
export function costOf(price: ModelPrice, usage: Usage): string {
	const cacheRead = price.cacheRead ?? price.input;
	const cacheWrite = price.cacheWrite ?? price.input;
	return decimal(usage.inputTokens)
		.times(price.input)
		.plus(decimal(usage.outputTokens).times(price.output ?? "0"))
		.plus(decimal(usage.cacheReadTokens).times(cacheRead))
		.plus(decimal(usage.cacheWriteTokens).times(cacheWrite))
		.div(MILLION, { precision: PRECISION })
		.toString();
}

/**
 * The most a chat request can cost: its input estimated from its length (few
 * characters per token, so the estimate errs high), and its output at the
 * full `maxTokens`. A request that asks for caching may write its whole input
 * to the cache, so its input is counted at the cache write price when that
 * one is higher.
 */
export function estimateChat(
	price: ModelPrice,
	request: ChatRequest,
	maxTokens: number,
): string {
	const tokens = estimateTokens(request);
	const written =
		request.cache === true &&
		decimal(price.cacheWrite ?? price.input).gt(price.input);
	return costOf(price, {
		inputTokens: written ? 0 : tokens,
		outputTokens: maxTokens,
		cacheReadTokens: 0,
		cacheWriteTokens: written ? tokens : 0,
	});
}

/** The most an embedding request can cost. */
export function estimateEmbed(
	price: ModelPrice,
	request: EmbedRequest,
): string {
	const characters = request.inputs.reduce(
		(total, input) => total + input.length,
		0,
	);
	return costOf(price, {
		inputTokens: Math.ceil(characters / CHARS_PER_TOKEN),
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	});
}

function estimateTokens(request: ChatRequest): number {
	let characters = (request.system ?? "").length;
	let images = 0;
	for (const message of request.messages) {
		if (typeof message.content === "string") {
			characters += message.content.length;
			continue;
		}
		for (const part of message.content) {
			if (part.type === "image") images += 1;
			else if (part.type === "text" || part.type === "reasoning") {
				characters += part.text.length;
			} else if (part.type === "tool_result") characters += part.content.length;
			else if (part.type === "tool_call") {
				characters += JSON.stringify(part.input ?? null).length;
			}
		}
	}
	for (const tool of request.tools ?? []) {
		characters += tool.name.length + tool.description.length;
		characters += JSON.stringify(tool.inputSchema).length;
	}
	if (request.output !== undefined) {
		characters += JSON.stringify(request.output.schema).length;
	}
	return Math.ceil(characters / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

/** Whether `a` is more than `b`, both decimal strings. */
export function exceeds(a: string, b: string): boolean {
	return decimal(a).gt(b);
}

export function add(a: string, b: string): string {
	return decimal(a).plus(b).toString();
}

export function subtract(a: string, b: string): string {
	return decimal(a).minus(b).toString();
}

export function isZero(value: string): boolean {
	return decimal(value).isZero();
}

function safe(value: string): Decimal | undefined {
	try {
		return decimal(value);
	} catch {
		return undefined;
	}
}
