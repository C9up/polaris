/**
 * A reply streamed to the browser as Server-Sent Events, over the response of
 * the request that asked for it (ream's `ctx.response.sse()`).
 *
 * That stream, not a relay channel, is the transport here: it belongs to the
 * one client waiting for this reply, and its close is a sure sign the client
 * left, on every instance, which is what lets the provider request be
 * cancelled. A relay channel reaches whoever subscribed, wherever they are,
 * but cannot tell polaris that nobody listens any more.
 */

import { codeOf } from "./log.js";
import type { RunEvent, RunResult } from "./PolarisClient.js";
import type {
	ChatResponse,
	StreamEvent,
	ToolCallPart,
	Usage,
} from "./types.js";

/**
 * What polaris needs of an SSE stream: ream's `SseStream` fits as it is, and
 * so does relay's.
 */
export interface SseSink {
	/** Send one named event. Answers `false` once the stream is closed. */
	send(event: string, data: unknown): Promise<boolean> | boolean;
	/** Called once when the stream closes, whoever closed it. */
	onClose(callback: () => void): void;
	/** Close the stream from the server. */
	end(): Promise<void> | void;
}

/** How a streamed reply ended. */
export type StreamToResult =
	| { readonly status: "done"; readonly response: ChatResponse }
	| SseFailure;

/** How a streamed tool run ended. */
export type StreamRunToResult =
	| { readonly status: "done"; readonly result: RunResult }
	| SseFailure;

/** The ways a stream to the browser ends without its last event. */
export type SseFailure =
	/** The client went away; the provider request was cancelled. */
	| { readonly status: "client_left" }
	/** The call failed; the client was sent an `error` event with its code. */
	| { readonly status: "failed"; readonly error: unknown };

/** The `done` event's data: what a page needs, none of the provider's raw blocks. */
export interface DoneEventData {
	readonly id: string;
	readonly provider: string;
	readonly model: string;
	readonly text: string;
	readonly stopReason: ChatResponse["stopReason"];
	readonly usage: Usage;
}

/** The `done` event's data at the end of a run: its last reply, with the run's steps and tokens. */
export interface RunDoneEventData extends DoneEventData {
	readonly steps: number;
}

/**
 * The `tool_result` event's data. The result itself stays on the server: it
 * is the application's data, read by the model, not meant for the page.
 */
export interface ToolResultEventData {
	readonly id: string;
	readonly name: string;
	readonly isError: boolean;
}

/** Why polaris cancelled the provider request: the client closed the stream. */
export class ClientLeft extends Error {
	constructor() {
		super("the client closed the stream");
		this.name = "ClientLeft";
	}
}

/**
 * Forward `events` to `sink` as events named by their type after `prefix`
 * (`text`, `tool_call`, `done`…, and `error` on a failure), and end the stream
 * after the last one. `leave` is aborted when the client closes the stream.
 * `encode` gives an event's data, and the result when it is the last one.
 * Never rejects: every outcome is in the result.
 */
export async function pipeToSse<E extends { readonly type: string }, R>(
	events: AsyncIterable<E>,
	sink: SseSink,
	leave: AbortController,
	prefix: string,
	encode: (event: E) => { readonly data: unknown; readonly last?: R },
): Promise<R | SseFailure> {
	try {
		for await (const event of events) {
			if (leave.signal.aborted) break;
			const { data, last } = encode(event);
			const sent = await sink.send(`${prefix}${event.type}`, data);
			if (!sent) {
				leave.abort(new ClientLeft());
				break;
			}
			if (last !== undefined) {
				await settle(() => sink.end());
				return last;
			}
		}
		// Leaving the loop early cancels the provider request.
		return { status: "client_left" };
	} catch (error) {
		if (leave.signal.aborted) return { status: "client_left" };
		// Only the code goes to the page: a message can carry the provider's
		// details, or the application's.
		await settle(() => sink.send(`${prefix}error`, { code: codeOf(error) }));
		await settle(() => sink.end());
		return { status: "failed", error };
	}
}

/**
 * Run `step` and swallow its failure: the stream is already closing, and the
 * caller of `streamTo()` usually does not await it (a ream route must return
 * before its stream starts), so a rejection would go unhandled.
 */
async function settle(step: () => unknown): Promise<void> {
	try {
		await step();
	} catch {
		// The stream is gone; there is nobody left to tell.
	}
}

/** A streamed reply's event, as `streamTo()` sends it. */
export function encodeStreamEvent(event: StreamEvent): {
	readonly data: unknown;
	readonly last?: StreamToResult;
} {
	switch (event.type) {
		case "text":
		case "reasoning":
			return { data: { text: event.text } };
		case "tool_call":
			return { data: toolCallData(event.call) };
		case "done":
			return {
				data: doneData(event.response),
				last: { status: "done", response: event.response },
			};
	}
}

/** A streamed run's event, as `streamRunTo()` sends it. */
export function encodeRunEvent(event: RunEvent): {
	readonly data: unknown;
	readonly last?: StreamRunToResult;
} {
	switch (event.type) {
		case "text":
		case "reasoning":
			return { data: { text: event.text } };
		case "tool_call":
			return { data: toolCallData(event.call) };
		case "tool_result": {
			const data: ToolResultEventData = {
				id: event.call.id,
				name: event.call.name,
				isError: event.result.isError === true,
			};
			return { data };
		}
		case "done": {
			const { result } = event;
			const data: RunDoneEventData = {
				...doneData(result.response),
				usage: result.usage,
				steps: result.steps,
			};
			return { data, last: { status: "done", result } };
		}
	}
}

function toolCallData(call: ToolCallPart): unknown {
	return { id: call.id, name: call.name, input: call.input };
}

function doneData(response: ChatResponse): DoneEventData {
	const { id, provider, model, text, stopReason, usage } = response;
	return { id, provider, model, text, stopReason, usage };
}
