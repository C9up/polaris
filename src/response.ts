import type {
	AssistantPart,
	ChatResponse,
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
	return {
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
	};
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
 * `toolCalls` are derived from `content`, and missing usage counts are 0.
 * Drivers build their responses with it, so the derived fields cannot drift
 * from the content they summarize.
 *
 * Usage the provider did not report, or reported with a count that cannot be
 * one (negative, fractional, not a number), is marked `usageUnknown`: the
 * wrong count is 0, and the call is not priced from it. A count of 0 would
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
	};
}

function readUsage(
	reported: ResponseInput["usage"],
): Pick<ChatResponse, "usage" | "usageUnknown"> {
	let unknown = reported === undefined;
	const count = (value: unknown): number => {
		if (value === undefined) return 0;
		if (isTokenCount(value)) return value;
		unknown = true;
		return 0;
	};
	const usage: Usage = {
		inputTokens: count(reported?.inputTokens),
		outputTokens: count(reported?.outputTokens),
		cacheReadTokens: count(reported?.cacheReadTokens),
		cacheWriteTokens: count(reported?.cacheWriteTokens),
	};
	return unknown ? { usage, usageUnknown: true } : { usage };
}
