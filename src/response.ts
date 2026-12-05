import type {
	AssistantPart,
	ChatResponse,
	ServerContainer,
	StopReason,
	ToolCallPart,
	Usage,
} from "./types.js";

export interface ResponseInput {
	readonly id: string;
	readonly provider: string;
	readonly model: string;
	readonly content: readonly AssistantPart[];
	readonly stopReason: StopReason;
	/**
	 * The token counts as the provider reported them, unchecked: leave it out
	 * when it reported none.
	 */
	readonly usage?: { readonly [K in keyof Usage]?: unknown };
	/** The provider's container the reply ran code in. */
	readonly container?: ServerContainer;
}

/** Usage of nothing yet: what a sum of usages starts from. */
export const NO_USAGE: Usage = {
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
};

/** Two usages added up: the cost of a run or of several attempts. */
export function addUsage(a: Usage, b: Usage): Usage {
	const serverToolUse = addCounters(a.serverToolUse, b.serverToolUse);
	return {
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
		...(serverToolUse !== undefined ? { serverToolUse } : {}),
	};
}

type Counters = NonNullable<Usage["serverToolUse"]>;

function addCounters(
	a: Counters | undefined,
	b: Counters | undefined,
): Counters | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	const sum: Record<string, number> = { ...a };
	for (const [counter, count] of Object.entries(b)) {
		sum[counter] = (sum[counter] ?? 0) + count;
	}
	return sum;
}

/** Whether `value` can be a count of tokens: a whole number, 0 or more. */
export function isTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether every count of `usage` can be one. */
export function isUsage(usage: Usage): boolean {
	return (
		isTokenCount(usage.inputTokens) &&
		isTokenCount(usage.outputTokens) &&
		isTokenCount(usage.cacheReadTokens) &&
		isTokenCount(usage.cacheWriteTokens)
	);
}

/**
 * Build a {@link ChatResponse} from what a provider returned: `text` and
 * `toolCalls` are derived from `content`.
 * Drivers build their responses with it, so the derived fields cannot drift
 * from the content they summarize.
 *
 * Usage the provider did not report, reported without its input or output
 * count, or with a count that cannot be one (negative, fractional, not a
 * number), is marked `usageUnknown`: the wrong count is 0, and the call is
 * not priced from it. Cache counts left out are 0. A count of 0 would
 * otherwise settle the call's budget as free.
 */
export function createResponse(input: ResponseInput): ChatResponse {
	const text = input.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	const toolCalls = input.content.filter(
		(part): part is ToolCallPart => part.type === "tool_call",
	);
	return {
		id: input.id,
		provider: input.provider,
		model: input.model,
		message: { role: "assistant", content: input.content },
		text,
		toolCalls,
		stopReason: input.stopReason,
		...readUsage(input.usage),
		...(input.container !== undefined ? { container: input.container } : {}),
	};
}

function readUsage(
	reported: ResponseInput["usage"],
): Pick<ChatResponse, "usage" | "usageUnknown"> {
	let unknown = reported === undefined;
	// Input and output are always reported by a provider that reports usage:
	// one left out (a gateway's `usage: {}`) would price the call as free. The
	// cache counts are left out by providers without a cache.
	const count = (value: unknown, required: boolean): number => {
		if (value === undefined && !required) return 0;
		if (isTokenCount(value)) return value;
		unknown = true;
		return 0;
	};
	let usage: Usage = {
		inputTokens: count(reported?.inputTokens, true),
		outputTokens: count(reported?.outputTokens, true),
		cacheReadTokens: count(reported?.cacheReadTokens, false),
		cacheWriteTokens: count(reported?.cacheWriteTokens, false),
	};
	const serverToolUse = readCounters(reported?.serverToolUse);
	if (serverToolUse !== undefined) usage = { ...usage, serverToolUse };
	return unknown ? { usage, usageUnknown: true } : { usage };
}

/**
 * The server tool counters that can be counts. They price nothing, so one
 * that cannot be a count is left out rather than marking the usage unknown.
 */
function readCounters(reported: unknown): Counters | undefined {
	if (typeof reported !== "object" || reported === null) return undefined;
	const counters: Record<string, number> = {};
	for (const [counter, count] of Object.entries(reported)) {
		if (isTokenCount(count)) counters[counter] = count;
	}
	return Object.keys(counters).length > 0 ? counters : undefined;
}
