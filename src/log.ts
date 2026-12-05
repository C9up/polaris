/**
 * A log of every exchange with a provider: who, what model, how it ended,
 * the tokens and the cost. No message content unless the application asks
 * for it, and a redaction function runs before every entry is handed over.
 */

import type { Cost } from "./cost.js";
import { withoutServerSecrets } from "./server-tools.js";
import type {
	ChatRequest,
	ChatResponse,
	EmbedRequest,
	EmbedResponse,
	StopReason,
	Usage,
} from "./types.js";

export interface ExchangeEntry {
	readonly provider: string;
	/** The model that answered, or the one asked for when there was no answer. */
	readonly model: string | undefined;
	readonly operation: "chat" | "stream" | "embed";
	readonly status: "ok" | "error" | "cancelled";
	/** The polaris code of a failed exchange, `null` for another error. */
	readonly errorCode?: string | null;
	readonly stopReason?: StopReason;
	readonly usage?: Usage;
	readonly cost?: Cost;
	readonly durationMs: number;
	/** The budget scope the call was made under. */
	readonly scope?: string;
	/** The provider's id for its response. */
	readonly responseId?: string;
	/** Only with `content: true`. */
	readonly request?: ChatRequest | EmbedRequest;
	/** Only with `content: true`. */
	readonly response?: ChatResponse | EmbedResponse;
}

export interface ExchangeLog {
	/** Receives every entry. A handler that throws does not fail the call. */
	handler(entry: ExchangeEntry): void | Promise<void>;
	/**
	 * Put the request and the response in the entry. Default false: messages
	 * hold personal data, and a log is the wrong place for it unless chosen.
	 */
	readonly content?: boolean;
	/** Runs on every entry before the handler: take out what must not be kept. */
	redact?(entry: ExchangeEntry): ExchangeEntry;
}

/** Hand `entry` to the log, without letting the log fail the call. */
export async function writeLog(
	log: ExchangeLog | undefined,
	entry: ExchangeEntry,
	content: {
		request: ChatRequest | EmbedRequest;
		response?: ChatResponse | EmbedResponse;
	},
): Promise<void> {
	if (log === undefined) return;
	try {
		const full: ExchangeEntry = log.content
			? {
					...entry,
					// MCP tokens are credentials, never content.
					request: withoutServerSecrets(content.request),
					...(content.response !== undefined
						? { response: content.response }
						: {}),
				}
			: entry;
		await log.handler(log.redact ? log.redact(full) : full);
	} catch {
		// A log is a side channel: it never decides whether a call succeeds.
	}
}

/** The polaris code of an error, or `null`. */
export function codeOf(error: unknown): string | null {
	const code: unknown =
		error instanceof Error ? Reflect.get(error, "code") : undefined;
	return typeof code === "string" && code.startsWith("E_POLARIS_")
		? code
		: null;
}
