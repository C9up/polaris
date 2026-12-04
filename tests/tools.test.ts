import rune from "@c9up/rune";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import { createResponse } from "../src/response.js";
import type { StandardSchema } from "../src/schema.js";
import { defineTool, type ToolContext, ToolError } from "../src/tools.js";
import type {
	AssistantPart,
	ChatRequest,
	ChatResponse,
	StopReason,
	ToolCallPart,
	ToolResultPart,
} from "../src/types.js";
import { ask, makeDriver } from "./helpers.js";

const cantonRule = (
	run: (input: { canton: string }, context: ToolContext) => unknown = ({
		canton,
	}) => `${canton}: 4.5%`,
) =>
	defineTool({
		name: "canton_rule",
		description: "Look up a tax rule for a Swiss canton",
		schema: rune.create({ canton: rune.string().minLength(2) }),
		run,
	});

function call(
	input: unknown,
	name = "canton_rule",
	id = "call_1",
): ToolCallPart {
	return { type: "tool_call", id, name, input };
}

function turn(
	stopReason: StopReason,
	calls: ToolCallPart[] = [],
	text = "",
): ChatResponse {
	const content: AssistantPart[] = [];
	if (text) content.push({ type: "text", text });
	content.push(...calls);
	return createResponse({
		id: `r-${Math.random()}`,
		provider: "test",
		model: "m",
		content,
		stopReason,
		usage: { inputTokens: 10, outputTokens: 2 },
	});
}

/** A provider that answers each request with the next scripted turn, and records what it was sent. */
function scripted(...turns: ChatResponse[]) {
	const requests: ChatRequest[] = [];
	const client = new Polaris({
		default: "main",
		providers: {
			main: () =>
				makeDriver({
					chat: async (request) => {
						requests.push(request);
						const next = turns.shift();
						if (!next) throw new Error("no turn left");
						return next;
					},
				}),
		},
	});
	return { polaris: client, requests };
}

function results(request: ChatRequest | undefined): ToolResultPart[] {
	const last = request?.messages.at(-1);
	if (last?.role !== "user" || typeof last.content === "string") return [];
	return last.content.filter(
		(part): part is ToolResultPart => part.type === "tool_result",
	);
}

describe("defineTool", () => {
	it("sends the schema's JSON Schema, and types the handler's input from it", () => {
		const tool = cantonRule((input) => {
			expectTypeOf(input).toEqualTypeOf<{ canton: string }>();
			return "";
		});
		expect(tool.definition).toEqual({
			name: "canton_rule",
			description: "Look up a tax rule for a Swiss canton",
			inputSchema: {
				type: "object",
				properties: { canton: { type: "string", minLength: 2 } },
				required: ["canton"],
				additionalProperties: false,
			},
		});
	});

	it("runs the handler on valid input, sending a string as it is and anything else as JSON", async () => {
		const context = {
			toolCallId: "call_1",
			signal: new AbortController().signal,
		};
		expect(await cantonRule().execute(call({ canton: "GE" }), context)).toEqual(
			{ ok: true, content: "GE: 4.5%" },
		);
		expect(
			await cantonRule(() => ({ rate: 4.5 })).execute(
				call({ canton: "GE" }),
				context,
			),
		).toEqual({
			ok: true,
			content: '{"rate":4.5}',
		});
	});

	it("answers invalid input with the schema's issues, without running the handler", async () => {
		const handler = vi.fn(() => "never");
		const outcome = await cantonRule(handler).execute(call({ canton: "G" }), {
			toolCallId: "call_1",
			signal: new AbortController().signal,
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.content).toMatch(/^Invalid input: canton: /);
		expect(handler).not.toHaveBeenCalled();
	});

	it("shows the model a ToolError's message, and nothing of any other error", async () => {
		const context = {
			toolCallId: "call_1",
			signal: new AbortController().signal,
		};
		const known = await cantonRule(() => {
			throw new ToolError("No canton named 'Genf'.");
		}).execute(call({ canton: "Genf" }), context);
		expect(known.content).toBe("No canton named 'Genf'.");

		const secret = new Error(
			"connect ECONNREFUSED postgres://admin:hunter2@db:5432",
		);
		const unknown = await cantonRule(() => {
			throw secret;
		}).execute(call({ canton: "GE" }), context);
		expect(unknown).toEqual({
			ok: false,
			content: "The tool failed.",
			error: secret,
		});
	});

	it("works with a schema from another library that speaks the same standards", async () => {
		const schema: StandardSchema<{ amount: number }> = {
			"~standard": {
				version: 1,
				vendor: "hand-written",
				validate: (value) =>
					typeof value === "object" &&
					value !== null &&
					typeof Reflect.get(value, "amount") === "number"
						? { value: { amount: Number(Reflect.get(value, "amount")) } }
						: {
								issues: [
									{
										message: "amount must be a number",
										path: [{ key: "amount" }],
									},
								],
							},
				jsonSchema: {
					input: () => ({
						$schema: "https://json-schema.org/draft/2020-12/schema",
						type: "object",
					}),
				},
			},
		};
		const tool = defineTool({
			name: "pay",
			description: "",
			schema,
			run: ({ amount }) => `paid ${amount}`,
		});
		const context = { toolCallId: "c", signal: new AbortController().signal };
		expect(tool.definition.inputSchema).toEqual({ type: "object" });
		expect(await tool.execute(call({ amount: 50 }, "pay"), context)).toEqual({
			ok: true,
			content: "paid 50",
		});
		expect((await tool.execute(call({}, "pay"), context)).content).toBe(
			"Invalid input: amount: amount must be a number",
		);
	});

	it.each([
		[{ name: "has space" }, /1 to 64 letters/],
		[
			{ schema: { "~standard": { version: 1 } } },
			/must implement Standard Schema v1/,
		],
		[{ schema: rune.create({}).schema }, /must implement Standard Schema v1/],
	])("refuses %j", (override, message) => {
		const spec = {
			name: "ok",
			description: "",
			schema: rune.create({ a: rune.string() }),
			run: () => "",
			...override,
		};
		// The overrides above are wrong on purpose: they are what a JavaScript caller can pass.
		expect(() => Reflect.apply(defineTool, undefined, [spec])).toThrow(message);
	});

	it("refuses a schema that does not describe an object", () => {
		const schema: StandardSchema<string> = {
			"~standard": {
				version: 1,
				vendor: "x",
				validate: () => ({ value: "" }),
				jsonSchema: { input: () => ({ type: "string" }) },
			},
		};
		expect(() =>
			defineTool({ name: "t", description: "", schema, run: () => "" }),
		).toThrow(/must describe an object/);
	});
});

describe("run", () => {
	it("runs the tools the model calls, sends the results back, and returns the final answer", async () => {
		const { polaris, requests } = scripted(
			turn("tool_use", [call({ canton: "GE" })], "Let me check."),
			turn("end", [], "Geneva taxes at 4.5%."),
		);
		const result = await polaris.run({
			...ask("Tax in Geneva?"),
			tools: [cantonRule()],
		});

		expect(result.response.text).toBe("Geneva taxes at 4.5%.");
		expect(result.steps).toBe(2);
		expect(result.usage).toEqual({
			inputTokens: 20,
			outputTokens: 4,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual([
			"canton_rule",
		]);
		expect(results(requests[1])).toEqual([
			{ type: "tool_result", toolCallId: "call_1", content: "GE: 4.5%" },
		]);
		expect(result.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("runs one turn's calls at once and answers them in one message, in order", async () => {
		let running = 0;
		let overlap = 0;
		const slow = cantonRule(async ({ canton }) => {
			running += 1;
			overlap = Math.max(overlap, running);
			await new Promise((resolve) => setTimeout(resolve, 10));
			running -= 1;
			return canton;
		});
		const { polaris, requests } = scripted(
			turn("tool_use", [
				call({ canton: "GE" }, "canton_rule", "a"),
				call({ canton: "VD" }, "canton_rule", "b"),
			]),
			turn("end", [], "done"),
		);
		await polaris.run({ ...ask(), tools: [slow] });
		expect(overlap).toBe(2);
		expect(
			results(requests[1]).map((part) => [part.toolCallId, part.content]),
		).toEqual([
			["a", "GE"],
			["b", "VD"],
		]);
	});

	it("sends invalid input and unknown tools back as errors the model can correct, and tells the application", async () => {
		const onToolError = vi.fn();
		const { polaris, requests } = scripted(
			turn("tool_use", [
				call({ canton: "G" }, "canton_rule", "a"),
				call({}, "made_up", "b"),
			]),
			turn("tool_use", [call({ canton: "GE" })]),
			turn("end", [], "ok"),
		);
		await polaris.run({ ...ask(), tools: [cantonRule()] }, { onToolError });

		const [invalid, unknown] = results(requests[1]);
		expect(invalid).toMatchObject({ toolCallId: "a", isError: true });
		expect(invalid?.content).toMatch(/^Invalid input: canton: /);
		expect(unknown).toEqual({
			type: "tool_result",
			toolCallId: "b",
			content: "There is no tool named 'made_up'.",
			isError: true,
		});
		expect(onToolError).toHaveBeenCalledTimes(2);
		expect(results(requests[2])).toEqual([
			{ type: "tool_result", toolCallId: "call_1", content: "GE: 4.5%" },
		]);
	});

	it("hands the handler the call's id and the run's signal", async () => {
		const controller = new AbortController();
		let seen: ToolContext | undefined;
		const tool = cantonRule((_input, context) => {
			seen = context;
			return "";
		});
		const { polaris } = scripted(
			turn("tool_use", [call({ canton: "GE" }, "canton_rule", "call_7")]),
			turn("end"),
		);
		await polaris.run(
			{ ...ask(), tools: [tool] },
			{ signal: controller.signal },
		);
		expect(seen?.toolCallId).toBe("call_7");
		expect(seen?.signal).toBe(controller.signal);
	});

	it("stops with E_POLARIS_TOO_MANY_STEPS when the model keeps calling tools", async () => {
		const { polaris, requests } = scripted(
			...Array.from({ length: 5 }, () =>
				turn("tool_use", [call({ canton: "GE" })]),
			),
		);
		await expect(
			polaris.run({ ...ask(), tools: [cantonRule()] }, { maxSteps: 3 }),
		).rejects.toThrow(errors.E_POLARIS_TOO_MANY_STEPS);
		expect(requests).toHaveLength(3);
	});

	it("returns a reply cut at the output limit without running its tool calls", async () => {
		const handler = vi.fn(() => "never");
		const { polaris } = scripted(turn("max_tokens", [call({ canton: "GE" })]));
		const result = await polaris.run({
			...ask(),
			tools: [cantonRule(handler)],
		});
		expect(result.response.stopReason).toBe("max_tokens");
		expect(handler).not.toHaveBeenCalled();
	});

	it("sends a paused turn back so the provider carries on", async () => {
		const { polaris, requests } = scripted(
			turn("pause", [], "Searching…"),
			turn("end", [], "Found it."),
		);
		const result = await polaris.run({ ...ask(), tools: [cantonRule()] });
		expect(result.response.text).toBe("Found it.");
		expect(requests[1]?.messages.at(-1)?.role).toBe("assistant");
	});

	it("refuses a maxSteps that is not a positive integer", async () => {
		const { polaris } = scripted();
		await expect(
			polaris.run({ ...ask(), tools: [] }, { maxSteps: 0 }),
		).rejects.toThrow(errors.E_POLARIS_INVALID_REQUEST);
	});

	it("refuses a reply that calls more tools than maxToolCalls, and runs none of them", async () => {
		const handler = vi.fn(() => "sent");
		const calls = (count: number) =>
			Array.from({ length: count }, (_, i) =>
				call({ canton: "GE" }, "canton_rule", `call_${i}`),
			);
		const { polaris } = scripted(turn("tool_use", calls(33)));
		await expect(
			polaris.run({ ...ask(), tools: [cantonRule(handler)] }),
		).rejects.toThrow(errors.E_POLARIS_TOO_MANY_TOOL_CALLS);
		expect(handler).not.toHaveBeenCalled();

		const within = scripted(
			turn("tool_use", calls(3)),
			turn("end", [], "done"),
		);
		await within.polaris.run(
			{ ...ask(), tools: [cantonRule(handler)] },
			{ maxToolCalls: 3 },
		);
		expect(handler).toHaveBeenCalledTimes(3);
	});

	it.each([0, -1, 1.5, Number.NaN])(
		"refuses a maxToolCalls of %s",
		async (maxToolCalls) => {
			const { polaris } = scripted();
			await expect(
				polaris.run({ ...ask(), tools: [] }, { maxToolCalls }),
			).rejects.toThrow(/`maxToolCalls` must be a positive integer/);
		},
	);
});
