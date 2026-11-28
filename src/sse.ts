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

import type { ChatResponse, StreamEvent, Usage } from "./types.js";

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

/** Why polaris cancelled the provider request: the client closed the stream. */
export class ClientLeft extends Error {
	constructor() {
		super("the client closed the stream");
		this.name = "ClientLeft";
	}
}

/**
 * Forward `events` to `sink` as named events (`text`, `reasoning`,
 * `tool_call`, `done`, `error`, after `prefix`), and end the stream when the
 * reply is complete. `leave` is aborted when the client closes the stream.
 * Never rejects: every outcome is in the result.
 */
export async function pipeToSse(
	events: AsyncIterable<StreamEvent>,
	sink: SseSink,
	leave: AbortController,
	prefix: string,
): Promise<StreamToResult> {
	try {
		for await (const event of events) {
			if (leave.signal.aborted) break;
			const sent = await sink.send(`${prefix}${event.type}`, dataOf(event));
			if (!sent) {
				leave.abort(new ClientLeft());
				break;
			}
			if (event.type === "done") {
				await settle(() => sink.end());
				return { status: "done", response: event.response };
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

function dataOf(event: StreamEvent): unknown {
	switch (event.type) {
		case "text":
		case "reasoning":
			return { text: event.text };
		case "tool_call":
			return {
				id: event.call.id,
				name: event.call.name,
				input: event.call.input,
			};
		case "done": {
			const { id, provider, model, text, stopReason, usage } = event.response;
			const data: DoneEventData = {
				id,
				provider,
				model,
				text,
				stopReason,
				usage,
			};
			return data;
		}
	}
}

function codeOf(error: unknown): string | null {
	const code: unknown =
		error instanceof Error ? Reflect.get(error, "code") : undefined;
	return typeof code === "string" && code.startsWith("E_POLARIS_")
		? code
		: null;
}
