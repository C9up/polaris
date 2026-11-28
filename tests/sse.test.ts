import { describe, expect, it } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import type { SseSink } from "../src/sse.js";
import type { PolarisDriver, StreamEvent } from "../src/types.js";
import { ask, makeDriver, reply, waitForAbort } from "./helpers.js";

/** An SSE stream that records what it was sent, and can be closed by "the client". */
function sink(options: { refuseAfter?: number } = {}) {
	const sent: { event: string; data: unknown }[] = [];
	const closers: (() => void)[] = [];
	let ended = false;
	const stream: SseSink = {
		send(event, data) {
			if (
				ended ||
				(options.refuseAfter !== undefined &&
					sent.length >= options.refuseAfter)
			)
				return false;
			sent.push({ event, data });
			return true;
		},
		onClose(callback) {
			closers.push(callback);
		},
		end() {
			ended = true;
			for (const close of closers) close();
		},
	};
	return {
		stream,
		sent,
		get ended() {
			return ended;
		},
		leave() {
			for (const close of closers) close();
		},
	};
}

function streaming(stream: PolarisDriver["stream"]) {
	return new Polaris({
		default: "main",
		providers: { main: () => makeDriver({ stream }) },
	});
}

const done: StreamEvent = { type: "done", response: reply("Hello") };

describe("streamTo", () => {
	it("sends each event by name, then done, and ends the stream", async () => {
		const out = sink();
		const polaris = streaming(async function* () {
			yield { type: "reasoning", text: "Hmm." };
			yield { type: "text", text: "Hel" };
			yield {
				type: "tool_call",
				call: {
					type: "tool_call",
					id: "c1",
					name: "lookup",
					input: { q: 1 },
					origin: { provider: "test", block: { secret: "raw" } },
				},
			};
			yield { type: "text", text: "lo" };
			yield done;
		});

		const result = await polaris.streamTo(out.stream, ask());

		expect(result.status).toBe("done");
		expect(out.sent).toEqual([
			{ event: "reasoning", data: { text: "Hmm." } },
			{ event: "text", data: { text: "Hel" } },
			{
				event: "tool_call",
				data: { id: "c1", name: "lookup", input: { q: 1 } },
			},
			{ event: "text", data: { text: "lo" } },
			{
				event: "done",
				data: {
					id: "r1",
					provider: "test",
					model: "test-model",
					text: "Hello",
					stopReason: "end",
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
					},
				},
			},
		]);
		expect(out.ended).toBe(true);
	});

	it("puts the prefix before every event name", async () => {
		const out = sink();
		await streaming(async function* () {
			yield { type: "text", text: "x" };
			yield done;
		}).streamTo(out.stream, ask(), { prefix: "polaris." });
		expect(out.sent.map((entry) => entry.event)).toEqual([
			"polaris.text",
			"polaris.done",
		]);
	});

	it("cancels the provider request when the client leaves, and sends nothing more", async () => {
		const out = sink();
		let providerSignal: AbortSignal | undefined;
		const polaris = streaming(async function* (_request, call) {
			providerSignal = call.signal;
			yield { type: "text", text: "first" };
			await waitForAbort(call.signal);
		});

		const pending = polaris.streamTo(out.stream, ask());
		while (out.sent.length === 0)
			await new Promise((resolve) => setTimeout(resolve, 1));
		out.leave();

		expect(await pending).toEqual({ status: "client_left" });
		expect(providerSignal?.aborted).toBe(true);
		expect(out.sent.map((entry) => entry.event)).toEqual(["text"]);
	});

	it("treats a stream that refuses a send as a client gone", async () => {
		const out = sink({ refuseAfter: 1 });
		let providerSignal: AbortSignal | undefined;
		const result = await streaming(async function* (_request, call) {
			providerSignal = call.signal;
			yield { type: "text", text: "one" };
			yield { type: "text", text: "two" };
			yield done;
		}).streamTo(out.stream, ask());
		expect(result.status).toBe("client_left");
		expect(providerSignal?.aborted).toBe(true);
	});

	it("sends the error's polaris code only, ends the stream, and hands the error back", async () => {
		const out = sink();
		const result = await streaming(async function* () {
			yield { type: "text", text: "par" };
			throw new errors.E_POLARIS_RATE_LIMITED([
				"test",
				"slow down, key sk-secret-123",
			]);
		}).streamTo(out.stream, ask());

		expect(result.status).toBe("failed");
		expect(out.sent.at(-1)).toEqual({
			event: "error",
			data: { code: "E_POLARIS_RATE_LIMITED" },
		});
		expect(JSON.stringify(out.sent)).not.toContain("sk-secret");
		expect(out.ended).toBe(true);
	});

	it("sends a null code for an error that is not polaris's", async () => {
		const out = sink();
		await streaming(async function* () {
			yield* [];
			throw new Error("database password is hunter2");
		}).streamTo(out.stream, ask());
		expect(out.sent).toEqual([{ event: "error", data: { code: null } }]);
	});

	it("keeps the caller's own signal", async () => {
		const out = sink();
		const controller = new AbortController();
		const polaris = streaming(async function* (_request, call) {
			yield { type: "text", text: "x" };
			await waitForAbort(call.signal);
		});
		const pending = polaris.streamTo(out.stream, ask(), {
			signal: controller.signal,
		});
		while (out.sent.length === 0)
			await new Promise((resolve) => setTimeout(resolve, 1));
		controller.abort(new Error("shutting down"));
		const result = await pending;
		expect(result.status).toBe("failed");
		expect(out.sent.at(-1)).toEqual({ event: "error", data: { code: null } });
	});
});
