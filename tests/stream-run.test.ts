/**
 * `streamRun()` and `streamRunTo()`: the tool loop of `run()`, read as it is
 * written. Driven by the fake where it can be, by a hand-written driver where
 * a test needs to hold a request open.
 */

import rune from "@c9up/rune";
import { describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import type { ExchangeEntry } from "../src/log.js";
import { Polaris } from "../src/Polaris.js";
import type { RunEvent, RunOptions, RunRequest } from "../src/PolarisClient.js";
import type { SseSink } from "../src/sse.js";
import { defineTool, type ToolContext, ToolError } from "../src/tools.js";
import { ask, makeDriver, rejection, waitForAbort } from "./helpers.js";

function app(entries: ExchangeEntry[] = []) {
	const polaris = new Polaris({
		default: "main",
		providers: { main: () => makeDriver() },
		pricing: {
			currency: "CHF",
			models: { "fake-model": { input: "1", output: "2" } },
		},
		log: { handler: (entry) => void entries.push(entry) },
	});
	return { polaris, fake: polaris.fake(), entries };
}

const cantonRule = (
	run: (input: { canton: string }, context: ToolContext) => unknown = ({
		canton,
	}) => `${canton}: 4.5%`,
	name = "canton_rule",
) =>
	defineTool({
		name,
		description: "Look up a tax rule for a Swiss canton",
		schema: rune.create({ canton: rune.string().minLength(2) }),
		run,
	});

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
	const seen: RunEvent[] = [];
	for await (const event of events) seen.push(event);
	return seen;
}

function lastOf(events: RunEvent[]) {
	const last = events.at(-1);
	if (last?.type !== "done") throw new Error("the run ended without done");
	return last.result;
}

/** Wait until `check` holds, a millisecond at a time. */
async function until(check: () => boolean): Promise<void> {
	while (!check()) await new Promise((resolve) => setTimeout(resolve, 1));
}

/** An SSE stream that records what it was sent, and can be closed by "the client". */
function sink() {
	const sent: { event: string; data: unknown }[] = [];
	const closers: (() => void)[] = [];
	let ended = false;
	const stream: SseSink = {
		send(event, data) {
			if (ended) return false;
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
		leave() {
			for (const close of closers) close();
		},
	};
}

describe("streamRun", () => {
	it("refuses a reply that calls more tools than maxToolCalls, and runs none of them", async () => {
		const { polaris, fake } = app();
		fake.reply({
			toolCalls: Array.from({ length: 3 }, () => ({
				name: "canton_rule",
				input: { canton: "GE" },
			})),
		});
		const handler = vi.fn(() => "sent");
		const seen: RunEvent[] = [];
		await expect(
			(async () => {
				for await (const event of polaris.streamRun(
					{ ...ask(), tools: [cantonRule(handler)] },
					{ maxToolCalls: 2 },
				))
					seen.push(event);
			})(),
		).rejects.toThrow(errors.E_POLARIS_TOO_MANY_TOOL_CALLS);
		expect(handler).not.toHaveBeenCalled();
		expect(seen.some((event) => event.type === "tool_result")).toBe(false);
	});

	it("yields every step's events and each tool result, and ends with what run() returns", async () => {
		const script = (fake: ReturnType<typeof app>["fake"]) =>
			fake
				.reply({
					reasoning: "Look it up.",
					text: "Checking.",
					toolCalls: [{ name: "canton_rule", input: { canton: "GE" } }],
				})
				.reply({ text: "Geneva: 4.5%.", chunks: ["Geneva: ", "4.5%."] });
		const request: RunRequest = { ...ask("Tax in GE?"), tools: [cantonRule()] };

		const streamed = app();
		script(streamed.fake);
		const events = await collect(streamed.polaris.streamRun(request));
		expect(events.map((event) => event.type)).toEqual([
			"reasoning",
			"text",
			"tool_call",
			"tool_result",
			"text",
			"text",
			"done",
		]);
		expect(events[3]).toMatchObject({
			type: "tool_result",
			call: { name: "canton_rule", input: { canton: "GE" } },
			result: { type: "tool_result", content: "GE: 4.5%" },
		});

		const plain = app();
		script(plain.fake);
		const run = await plain.polaris.run(request);
		const result = lastOf(events);
		expect(result.response.text).toBe("Geneva: 4.5%.");
		expect(result.steps).toBe(2);
		expect(result.usage).toEqual(run.usage);
		expect(result.cost).toEqual(run.cost);
		expect(result.messages.map((message) => message.role)).toEqual(
			run.messages.map((message) => message.role),
		);
		expect(result.messages.at(-2)).toEqual(run.messages.at(-2));
	});

	it("sends each step through the exchange log, and the run costs their sum", async () => {
		const { polaris, fake, entries } = app();
		fake.callTool("canton_rule", { canton: "VD" }).reply({
			text: "Done.",
			usage: { inputTokens: 1000, outputTokens: 500 },
		});
		const result = lastOf(
			await collect(polaris.streamRun({ ...ask(), tools: [cantonRule()] })),
		);

		expect(entries.map((entry) => [entry.operation, entry.status])).toEqual([
			["stream", "ok"],
			["stream", "ok"],
		]);
		const sum = entries.reduce(
			(total, entry) => total + Number(entry.cost?.amount),
			0,
		);
		expect(Number(result.cost?.amount)).toBeCloseTo(sum, 12);
		expect(result.cost?.currency).toBe("CHF");
	});

	it("keeps each step to the scope's budget", async () => {
		const polaris = new Polaris({
			default: "main",
			providers: { main: () => makeDriver() },
			pricing: {
				currency: "CHF",
				models: { "fake-model": { input: "1", output: "2" } },
			},
			// The first step spends the whole limit: the second is refused.
			budget: { limit: { "user:1": "0.003" } },
		});
		const fake = polaris.fake({ maxTokens: 1000 });
		fake
			.reply({
				toolCalls: [{ name: "canton_rule", input: { canton: "VD" } }],
				usage: { inputTokens: 1000, outputTokens: 1000 },
			})
			.reply("Done.");
		const events: RunEvent[] = [];
		const error = await rejection(
			(async () => {
				for await (const event of polaris.streamRun(
					{ ...ask(), tools: [cantonRule()] },
					{ scope: "user:1" },
				))
					events.push(event);
			})(),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_BUDGET_EXCEEDED);
		expect(events.map((event) => event.type)).toEqual([
			"tool_call",
			"tool_result",
		]);
		expect(fake.requests).toHaveLength(1);
	});

	it("keeps run()'s rules: input checked, errors reduced, the application told", async () => {
		const { polaris, fake } = app();
		const onToolError = vi.fn();
		fake
			.reply({
				toolCalls: [
					{ name: "canton_rule", input: { canton: "G" }, id: "bad_input" },
					{ name: "refusing", input: { canton: "GE" }, id: "tool_error" },
					{ name: "crashing", input: { canton: "GE" }, id: "crash" },
					{ name: "missing", input: {}, id: "unknown" },
				],
			})
			.reply("Sorry.");
		const run = vi.fn(() => "never");
		const events = await collect(
			polaris.streamRun(
				{
					...ask(),
					tools: [
						cantonRule(run),
						cantonRule(() => {
							throw new ToolError("No canton named 'GE' here.");
						}, "refusing"),
						cantonRule(() => {
							throw new Error("db password=hunter2 refused");
						}, "crashing"),
					],
				},
				{ onToolError },
			),
		);

		const results = new Map(
			events.flatMap((event) =>
				event.type === "tool_result"
					? [[event.call.id, event.result] as const]
					: [],
			),
		);
		expect(run).not.toHaveBeenCalled();
		expect(results.get("bad_input")).toMatchObject({ isError: true });
		expect(results.get("bad_input")?.content).toMatch(/^Invalid input: /);
		expect(results.get("tool_error")).toMatchObject({
			content: "No canton named 'GE' here.",
			isError: true,
		});
		expect(results.get("crash")).toMatchObject({
			content: "The tool failed.",
			isError: true,
		});
		expect(results.get("unknown")?.content).toBe(
			"There is no tool named 'missing'.",
		);
		expect(onToolError).toHaveBeenCalledTimes(4);
		expect(JSON.stringify(events)).not.toContain("hunter2");

		// The results go back in the order of the calls, whatever order they finished in.
		const sent = fake.requests[1]?.messages.at(-1);
		expect(
			sent?.role === "user" && typeof sent.content !== "string"
				? sent.content.map((part) =>
						part.type === "tool_result" ? part.toolCallId : part.type,
					)
				: [],
		).toEqual(["bad_input", "tool_error", "crash", "unknown"]);
	});

	it("announces each result as soon as its tool is done", async () => {
		const { polaris, fake } = app();
		fake
			.reply({
				toolCalls: [
					{ name: "slow", input: { canton: "GE" }, id: "slow" },
					{ name: "fast", input: { canton: "VD" }, id: "fast" },
				],
			})
			.reply("Both.");
		let release = () => {};
		const slowDone = new Promise<void>((resolve) => {
			release = resolve;
		});
		const order: string[] = [];
		for await (const event of polaris.streamRun({
			...ask(),
			tools: [
				cantonRule(async () => {
					await slowDone;
					return "slow";
				}, "slow"),
				cantonRule(() => "fast", "fast"),
			],
		})) {
			if (event.type === "tool_result") {
				order.push(event.call.id);
				release();
			}
		}
		expect(order).toEqual(["fast", "slow"]);
	});

	it("raises E_POLARIS_TOO_MANY_STEPS when the model keeps calling tools", async () => {
		const { polaris, fake } = app();
		fake
			.callTool("canton_rule", { canton: "GE" })
			.callTool("canton_rule", { canton: "GE" });
		const events: RunEvent[] = [];
		const error = await rejection(
			(async () => {
				for await (const event of polaris.streamRun(
					{ ...ask(), tools: [cantonRule()] },
					{ maxSteps: 2 },
				))
					events.push(event);
			})(),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_TOO_MANY_STEPS);
		expect(events.filter((event) => event.type === "tool_result")).toHaveLength(
			2,
		);
	});

	it("does not run the tool calls of a reply cut at the output limit", async () => {
		const { polaris, fake } = app();
		const run = vi.fn(() => "never");
		fake.reply({
			toolCalls: [{ name: "canton_rule", input: { canton: "GE" } }],
			stopReason: "max_tokens",
		});
		const events = await collect(
			polaris.streamRun({ ...ask(), tools: [cantonRule(run)] }),
		);
		expect(run).not.toHaveBeenCalled();
		expect(lastOf(events)).toMatchObject({
			steps: 1,
			response: { stopReason: "max_tokens" },
		});
	});

	it("sends a paused turn back so the provider carries on", async () => {
		const { polaris, fake } = app();
		fake.reply({ text: "Searching", stopReason: "pause" }).reply("Found.");
		const result = lastOf(
			await collect(polaris.streamRun({ ...ask(), tools: [cantonRule()] })),
		);
		expect(result.steps).toBe(2);
		expect(fake.requests[1]?.messages.at(-1)).toMatchObject({
			role: "assistant",
		});
	});

	it("refuses a maxSteps that is not a positive integer", async () => {
		const { polaris } = app();
		const options: RunOptions = { maxSteps: 0 };
		expect(
			await rejection(
				collect(polaris.streamRun({ ...ask(), tools: [] }, options)),
			),
		).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
	});

	it("cancels the provider request in flight when the loop is left", async () => {
		let providerSignal: AbortSignal | undefined;
		const polaris = new Polaris({
			default: "main",
			providers: {
				main: () =>
					makeDriver({
						async *stream(_request, call) {
							providerSignal = call.signal;
							yield { type: "text", text: "first" };
							await waitForAbort(call.signal);
						},
					}),
			},
		});
		for await (const event of polaris.streamRun({
			...ask(),
			tools: [cantonRule()],
		})) {
			expect(event).toEqual({ type: "text", text: "first" });
			break;
		}
		expect(providerSignal?.aborted).toBe(true);
	});

	it("aborts the signal of the tools still running when the loop is left", async () => {
		const { polaris, fake } = app();
		fake.reply({
			toolCalls: [
				{ name: "fast", input: { canton: "VD" }, id: "fast" },
				{ name: "slow", input: { canton: "GE" }, id: "slow" },
			],
		});
		let slowSignal: AbortSignal | undefined;
		for await (const event of polaris.streamRun({
			...ask(),
			tools: [
				cantonRule(() => "fast", "fast"),
				cantonRule(async (_input, { signal }) => {
					slowSignal = signal;
					await waitForAbort(signal);
				}, "slow"),
			],
		})) {
			if (event.type === "tool_result") break;
		}
		expect(slowSignal?.aborted).toBe(true);
	});

	it("stops waiting on a tool when the caller's signal aborts, and hands the tool that signal", async () => {
		const { polaris, fake } = app();
		fake.callTool("canton_rule", { canton: "GE" });
		const cancel = new AbortController();
		let toolSignal: AbortSignal | undefined;
		const pending = collect(
			polaris.streamRun(
				{
					...ask(),
					tools: [
						// A handler that ignores its signal: the run does not wait for it.
						cantonRule((_input, { signal }) => {
							toolSignal = signal;
							return new Promise(() => {});
						}),
					],
				},
				{ signal: cancel.signal },
			),
		);
		await until(() => toolSignal !== undefined);
		cancel.abort(new Error("the user went away"));
		expect(String(await rejection(pending))).toContain("the user went away");
		expect(toolSignal?.aborted).toBe(true);
	});

	it("is the default provider's on the manager", async () => {
		const { polaris, fake } = app();
		fake.reply("Hello.");
		const events = await collect(
			polaris.use("main").streamRun({ ...ask(), tools: [] }),
		);
		expect(lastOf(events).response.text).toBe("Hello.");
	});
});

describe("streamRunTo", () => {
	it("sends each event by name, a tool result without its content, then done with the run's steps", async () => {
		const { polaris, fake } = app();
		fake
			.callTool("canton_rule", { canton: "GE" }, "call_1")
			.reply("Geneva: 4.5%.");
		const out = sink();
		const outcome = await polaris.streamRunTo(
			out.stream,
			{ ...ask(), tools: [cantonRule(() => "secret rate table")] },
			{ prefix: "ai." },
		);

		expect(out.sent.map((entry) => entry.event)).toEqual([
			"ai.tool_call",
			"ai.tool_result",
			"ai.text",
			"ai.done",
		]);
		expect(out.sent[1]?.data).toEqual({
			id: "call_1",
			name: "canton_rule",
			isError: false,
		});
		expect(JSON.stringify(out.sent)).not.toContain("secret rate table");
		if (outcome.status !== "done") throw new Error(outcome.status);
		expect(out.sent[3]?.data).toMatchObject({
			text: "Geneva: 4.5%.",
			steps: 2,
			usage: outcome.result.usage,
		});
		expect(outcome.result.steps).toBe(2);
	});

	it("sends a failed tool as isError, with nothing of its error", async () => {
		const { polaris, fake } = app();
		fake.callTool("canton_rule", { canton: "GE" }, "call_1").reply("Sorry.");
		const out = sink();
		await polaris.streamRunTo(out.stream, {
			...ask(),
			tools: [
				cantonRule(() => {
					throw new Error("db password=hunter2 refused");
				}),
			],
		});
		expect(out.sent[1]).toEqual({
			event: "tool_result",
			data: { id: "call_1", name: "canton_rule", isError: true },
		});
		expect(JSON.stringify(out.sent)).not.toContain("hunter2");
	});

	it("cancels the run when the client leaves in the middle of a tool", async () => {
		const { polaris, fake } = app();
		fake.callTool("canton_rule", { canton: "GE" });
		let toolSignal: AbortSignal | undefined;
		const out = sink();
		const pending = polaris.streamRunTo(out.stream, {
			...ask(),
			tools: [
				cantonRule(async (_input, { signal }) => {
					toolSignal = signal;
					await waitForAbort(signal);
				}),
			],
		});
		await until(() => toolSignal !== undefined);
		out.leave();

		expect(await pending).toEqual({ status: "client_left" });
		expect(toolSignal?.aborted).toBe(true);
		expect(out.sent.map((entry) => entry.event)).toEqual(["tool_call"]);
	});

	it("sends the error's polaris code only, and hands the error back", async () => {
		const { polaris, fake } = app();
		fake.callTool("canton_rule", { canton: "GE" });
		const out = sink();
		const outcome = await polaris.streamRunTo(
			out.stream,
			{ ...ask(), tools: [cantonRule()] },
			{ maxSteps: 1 },
		);
		expect(outcome.status).toBe("failed");
		expect(out.sent.at(-1)).toEqual({
			event: "error",
			data: { code: "E_POLARIS_TOO_MANY_STEPS" },
		});
	});
});
