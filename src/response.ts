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
	readonly usage?: Partial<Usage>;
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

/**
 * Build a {@link ChatResponse} from what a provider returned: `text` and
 * `toolCalls` are derived from `content`, and missing usage counts are 0.
 * Drivers build their responses with it, so the derived fields cannot drift
 * from the content they summarize.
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
		usage: {
			inputTokens: input.usage?.inputTokens ?? 0,
			outputTokens: input.usage?.outputTokens ?? 0,
			cacheReadTokens: input.usage?.cacheReadTokens ?? 0,
			cacheWriteTokens: input.usage?.cacheWriteTokens ?? 0,
		},
	};
}
