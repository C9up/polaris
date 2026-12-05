/**
 * Tools added while a run runs (`context.addTools`), and tools sent from the
 * first request but callable only once added (`inactiveTools`).
 */

import rune from "@c9up/rune";
import { describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import type { RunEvent, RunRequest } from "../src/PolarisClient.js";
import {
	defineTool,
	MAX_RUN_TOOLS,
	type PolarisTool,
	type ToolContext,
	ToolError,
} from "../src/tools.js";
import type { ChatRequest, ToolResultPart } from "../src/types.js";
import { ask, makeDriver, rejection } from "./helpers.js";

function app() {
	const polaris = new Polaris({
		default: "main",
		providers: { main: () => makeDriver() },
	});
	return { polaris, fake: polaris.fake() };
}

const named = (
	name: string,
	run: (input: { canton: string }, context: ToolContext) => unknown = ({
		canton,
	}) => `${name}: ${canton}`,
) =>
	defineTool({
		name,
		description: `The ${name} tool`,
		schema: rune.create({ canton: rune.string() }),
		run,
	});

/** A tool that adds `tools` to its run, and says what came of it. */
const loader = (tools: () => readonly PolarisTool[], name = "load") =>
	named(name, (_input, { addTools }) => {
		addTools(tools());
		return "loaded";
	});

function toolNames(request: ChatRequest | undefined): string[] {
	return (request?.tools ?? []).map((tool) => tool.name);
}

/** The tool results the request at `index` answered, by content. */
function answered(requests: readonly ChatRequest[], index: number): string[] {
	const last = requests[index]?.messages.at(-1);
	if (last?.role !== "user" || typeof last.content === "string") return [];
	return last.content
		.filter((part): part is ToolResultPart => part.type === "tool_result")
		.map((part) => part.content);
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
	const seen: RunEvent[] = [];
	for await (const event of events) seen.push(event);
	return seen;
}

describe("addTools", () => {
	it("lets a running tool add tools, which the next request sends and the model can call", async () => {
		const { polaris, fake } = app();
		const rate = named("rate");
		fake
			.callTool("load", { canton: "GE" })
			.callTool("rate", { canton: "VD" })
			.reply("Done.");
		const result = await polaris.run({
			...ask(),
			tools: [loader(() => [rate])],
		});
		expect(result.response.text).toBe("Done.");
		expect(fake.requests.map(toolNames)).toEqual([
			["load"],
			["load", "rate"],
			["load", "rate"],
		]);
		expect(answered(fake.requests, 2)).toEqual(["rate: VD"]);
	});

	it("adds the tools once the turn is answered: the other calls of that turn do not see them", async () => {
		const { polaris, fake } = app();
		fake
			.reply({
				toolCalls: [
					{ name: "load", input: { canton: "GE" } },
					{ name: "rate", input: { canton: "VD" } },
				],
			})
			.reply("Done.");
		await polaris.run({ ...ask(), tools: [loader(() => [named("rate")])] });
		expect(answered(fake.requests, 1)).toEqual([
			"loaded",
			"There is no tool named 'rate'.",
		]);
		expect(toolNames(fake.requests[1])).toEqual(["load", "rate"]);
	});

	it("leaves a tool already in the run as it is, so loading twice is harmless", async () => {
		const { polaris, fake } = app();
		const rate = named("rate");
		const load = loader(() => [rate, rate]);
		fake
			.callTool("load", { canton: "GE" })
			.callTool("load", { canton: "GE" })
			.reply("Done.");
		await polaris.run({ ...ask(), tools: [load] });
		expect(answered(fake.requests, 2)).toEqual(["loaded"]);
		expect(toolNames(fake.requests[2])).toEqual(["load", "rate"]);
	});

	it("refuses another tool under a name the run has, with a ToolError the model reads, and adds none of the batch", async () => {
		const { polaris, fake } = app();
		const onToolError = vi.fn();
		fake.callTool("load", { canton: "GE" }).reply("Done.");
		await polaris.run(
			{
				...ask(),
				tools: [loader(() => [named("rate"), named("load")])],
			},
			{ onToolError },
		);
		expect(answered(fake.requests, 1)).toEqual([
			"A tool named 'load' is already in this run; nothing was added.",
		]);
		expect(toolNames(fake.requests[1])).toEqual(["load"]);
		expect(onToolError.mock.calls[0]?.[0]).toBeInstanceOf(ToolError);
	});

	it("refuses two tools of one batch under the same name", async () => {
		const { polaris, fake } = app();
		fake.callTool("load", { canton: "GE" }).reply("Done.");
		await polaris.run({
			...ask(),
			tools: [loader(() => [named("rate"), named("rate")])],
		});
		expect(answered(fake.requests, 1)).toEqual([
			"A tool named 'rate' is already in this run; nothing was added.",
		]);
	});

	it("bounds the tools of a run, when it starts and as tools are added", async () => {
		const many = (count: number, prefix: string) =>
			Array.from({ length: count }, (_, index) => named(`${prefix}${index}`));
		const { polaris, fake } = app();
		const error = await rejection(
			polaris.run({ ...ask(), tools: many(MAX_RUN_TOOLS + 1, "t") }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(fake.requests).toHaveLength(0);

		fake.callTool("load", { canton: "GE" }).reply("Done.");
		await polaris.run({
			...ask(),
			tools: [loader(() => many(2, "b")), ...many(MAX_RUN_TOOLS - 2, "a")],
		});
		expect(answered(fake.requests, 1)).toEqual([
			`This run cannot hold more than ${MAX_RUN_TOOLS} tools; nothing was added.`,
		]);
		expect(fake.requests[1]?.tools).toHaveLength(MAX_RUN_TOOLS - 1);
	});

	it("refuses a run whose tools share a name, or are not tools", async () => {
		const { polaris, fake } = app();
		const twice = await rejection(
			polaris.run({ ...ask(), tools: [named("rate"), named("rate")] }),
		);
		expect(twice).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(String(twice)).toContain("two tools are named 'rate'");
		const across = await rejection(
			polaris.run({
				...ask(),
				tools: [named("rate")],
				inactiveTools: [named("rate")],
			}),
		);
		expect(across).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		const notATool = await rejection(
			polaris.run({
				...ask(),
				tools: [{ name: "rate" } as unknown as PolarisTool],
			}),
		);
		expect(notATool).toBeInstanceOf(errors.E_POLARIS_INVALID_REQUEST);
		expect(fake.requests).toHaveLength(0);
	});

	it("hides from the model a handler that adds something else than tools, and tells the application", async () => {
		const { polaris, fake } = app();
		const onToolError = vi.fn();
		fake.callTool("load", { canton: "GE" }).reply("Done.");
		await polaris.run(
			{
				...ask(),
				tools: [loader(() => [{ name: "x" } as unknown as PolarisTool])],
			},
			{ onToolError },
		);
		expect(answered(fake.requests, 1)).toEqual(["The tool failed."]);
		expect(onToolError.mock.calls[0]?.[0]).toBeInstanceOf(
			errors.E_POLARIS_INVALID_REQUEST,
		);
	});

	it("refuses to add tools outside a run", async () => {
		const outcome = await loader(() => [named("rate")]).execute(
			{ type: "tool_call", id: "c1", name: "load", input: { canton: "GE" } },
			{ toolCallId: "c1", signal: new AbortController().signal },
		);
		expect(outcome).toMatchObject({
			ok: false,
			content: "Tools can only be added during a run.",
		});
	});

	it("counts the calls to added tools against maxToolCalls", async () => {
		const { polaris, fake } = app();
		fake.callTool("load", { canton: "GE" }).reply({
			toolCalls: [
				{ name: "rate", input: { canton: "GE" } },
				{ name: "rate", input: { canton: "VD" } },
			],
		});
		const error = await rejection(
			polaris.run(
				{ ...ask(), tools: [loader(() => [named("rate")])] },
				{ maxToolCalls: 1 },
			),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_TOO_MANY_TOOL_CALLS);
	});

	it("adds tools the same way in a streamed run", async () => {
		const { polaris, fake } = app();
		fake
			.callTool("load", { canton: "GE" })
			.callTool("rate", { canton: "VD" })
			.reply("Done.");
		const request: RunRequest = {
			...ask(),
			tools: [loader(() => [named("rate")])],
		};
		const events = await collect(polaris.streamRun(request));
		const results = events.flatMap((event) =>
			event.type === "tool_result" ? [event.result.content] : [],
		);
		expect(results).toEqual(["loaded", "rate: VD"]);
		expect(fake.requests.map(toolNames)).toEqual([
			["load"],
			["load", "rate"],
			["load", "rate"],
		]);
	});
});

describe("inactiveTools", () => {
	it("sends inactive tools from the first request, refuses their calls until a tool adds them, then runs them", async () => {
		const { polaris, fake } = app();
		const rate = named("rate");
		const onToolError = vi.fn();
		fake
			.callTool("rate", { canton: "GE" })
			.callTool("load", { canton: "GE" })
			.callTool("rate", { canton: "VD" })
			.reply("Done.");
		await polaris.run(
			{ ...ask(), tools: [loader(() => [rate])], inactiveTools: [rate] },
			{ onToolError },
		);
		expect(fake.requests.map(toolNames)).toEqual([
			["load", "rate"],
			["load", "rate"],
			["load", "rate"],
			["load", "rate"],
		]);
		expect(answered(fake.requests, 1)).toEqual([
			"The tool 'rate' is not available yet.",
		]);
		expect(answered(fake.requests, 3)).toEqual(["rate: VD"]);
		expect(onToolError).toHaveBeenCalledTimes(1);
	});

	it("refuses to make another tool active under an inactive tool's name", async () => {
		const { polaris, fake } = app();
		fake.callTool("load", { canton: "GE" }).reply("Done.");
		await polaris.run({
			...ask(),
			tools: [loader(() => [named("rate")])],
			inactiveTools: [named("rate")],
		});
		expect(answered(fake.requests, 1)).toEqual([
			"A tool named 'rate' is already in this run; nothing was added.",
		]);
	});

	it("activates an inactive tool once, however often it is added", async () => {
		const { polaris, fake } = app();
		const rate = named("rate");
		fake
			.callTool("load", { canton: "GE" })
			.callTool("load", { canton: "GE" })
			.callTool("rate", { canton: "VD" })
			.reply("Done.");
		await polaris.run({
			...ask(),
			tools: [loader(() => [rate, rate])],
			inactiveTools: [rate],
		});
		expect(answered(fake.requests, 3)).toEqual(["rate: VD"]);
		expect(toolNames(fake.requests[3])).toEqual(["load", "rate"]);
	});
});
