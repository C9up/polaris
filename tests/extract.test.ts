import rune from "@c9up/rune";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import { createResponse } from "../src/response.js";
import type {
	AssistantPart,
	ChatRequest,
	ChatResponse,
	DriverFeatures,
	StopReason,
	ToolCallPart,
} from "../src/types.js";
import { ask, makeDriver, rejection } from "./helpers.js";

const profile = rune.create({
	canton: rune.string().minLength(2),
	borderCommuter: rune.boolean(),
});

function reply(
	text: string,
	stopReason: StopReason = "end",
	calls: ToolCallPart[] = [],
): ChatResponse {
	const content: AssistantPart[] = [];
	if (text) content.push({ type: "text", text });
	content.push(...calls);
	return createResponse({
		id: "r",
		provider: "test",
		model: "m",
		content,
		stopReason,
		usage: { inputTokens: 30, outputTokens: 5 },
	});
}

function scripted(
	features: Partial<DriverFeatures>,
	...replies: ChatResponse[]
) {
	const requests: ChatRequest[] = [];
	const polaris = new Polaris({
		default: "main",
		providers: {
			main: () =>
				makeDriver({
					features,
					chat: async (request) => {
						requests.push(request);
						const next = replies.shift();
						if (!next) throw new Error("no reply left");
						return next;
					},
				}),
		},
	});
	return { polaris, requests };
}

const userSays = ask("I live in Annemasse and work in Geneva.");

describe("extract through the provider's structured output", () => {
	it("returns the value typed and validated by the schema", async () => {
		const { polaris, requests } = scripted(
			{},
			reply('{"canton":"GE","borderCommuter":true}'),
		);
		const result = await polaris.extract({
			...userSays,
			schema: profile,
			name: "profile",
			description: "The person's situation",
		});

		expectTypeOf(result.value).toEqualTypeOf<{
			canton: string;
			borderCommuter: boolean;
		}>();
		expect(result.value).toEqual({ canton: "GE", borderCommuter: true });
		expect(result.attempts).toBe(1);
		// The schema's own input shape, as rune describes it.
		expect(requests[0]?.output).toEqual({
			name: "profile",
			description: "The person's situation",
			schema: profile["~standard"].jsonSchema.input(),
		});
		expect(requests[0]?.tools).toBeUndefined();
	});

	it("sends an answer that fails the schema back with its issues, and takes the corrected one", async () => {
		const { polaris, requests } = scripted(
			{},
			reply('{"canton":"G","borderCommuter":true}'),
			reply('{"canton":"GE","borderCommuter":true}'),
		);
		const result = await polaris.extract({ ...userSays, schema: profile });

		expect(result.value.canton).toBe("GE");
		expect(result.attempts).toBe(2);
		expect(result.usage.inputTokens).toBe(60);
		const retry = requests[1]?.messages;
		expect(retry?.at(-2)?.role).toBe("assistant");
		expect(retry?.at(-1)).toEqual({
			role: "user",
			content: expect.stringMatching(
				/^Your answer did not match the schema: canton: .+\. Answer again\.$/,
			),
		});
	});

	it("treats an answer that is not JSON as one more failure to correct", async () => {
		const { polaris } = scripted(
			{},
			reply("Sure! Here it is:"),
			reply('{"canton":"VD","borderCommuter":false}'),
		);
		expect(
			(await polaris.extract({ ...userSays, schema: profile })).value.canton,
		).toBe("VD");
	});

	it("raises E_POLARIS_INVALID_OUTPUT with the issues once the retries are spent", async () => {
		const { polaris, requests } = scripted(
			{},
			reply('{"canton":"G"}'),
			reply('{"canton":"G"}'),
		);
		const error = await rejection(
			polaris.extract({ ...userSays, schema: profile }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_OUTPUT);
		expect(String(Reflect.get(Object(error), "message"))).toMatch(
			/after 2 attempts: .*canton/,
		);
		expect(
			Reflect.get(Object(Reflect.get(Object(error), "cause")), "issues"),
		).not.toHaveLength(0);
		expect(requests).toHaveLength(2);
	});

	it("does not ask again when retries is 0", async () => {
		const { polaris, requests } = scripted({}, reply("{}"));
		await expect(
			polaris.extract({ ...userSays, schema: profile }, { retries: 0 }),
		).rejects.toThrow(/after 1 attempts/);
		expect(requests).toHaveLength(1);
	});

	it.each([
		["refusal", /refused to answer/],
		["max_tokens", /cut at the output limit/],
	])("does not retry an answer stopped by %s", async (stopReason, message) => {
		const { polaris, requests } = scripted(
			{},
			reply("", stopReason === "refusal" ? "refusal" : "max_tokens"),
		);
		await expect(
			polaris.extract({ ...userSays, schema: profile }),
		).rejects.toThrow(message);
		expect(requests).toHaveLength(1);
	});
});

describe("extract through a tool, for a provider without structured output", () => {
	const answer = (input: unknown, id = "call_1"): ToolCallPart => ({
		type: "tool_call",
		id,
		name: "profile",
		input,
	});

	it("asks for the tool, reads its input, and validates it", async () => {
		const { polaris, requests } = scripted(
			{ structuredOutput: false },
			reply("", "tool_use", [answer({ canton: "GE", borderCommuter: true })]),
		);
		const result = await polaris.extract({
			...userSays,
			system: "You help newcomers.",
			schema: profile,
			name: "profile",
		});

		expect(result.value).toEqual({ canton: "GE", borderCommuter: true });
		expect(requests[0]?.output).toBeUndefined();
		expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual(["profile"]);
		expect(requests[0]?.toolChoice).toBe("auto");
		expect(requests[0]?.system).toBe(
			"You help newcomers.\n\nAnswer by calling the tool 'profile' with the result.",
		);
	});

	it("answers a failed call with a tool error, and a missing call with a reminder", async () => {
		const { polaris, requests } = scripted(
			{ structuredOutput: false },
			reply("", "tool_use", [answer({ canton: "G", borderCommuter: true })]),
			reply("I think it is Geneva."),
			reply("", "tool_use", [
				answer({ canton: "GE", borderCommuter: true }, "call_3"),
			]),
		);
		const result = await polaris.extract(
			{ ...userSays, schema: profile, name: "profile" },
			{ retries: 2 },
		);

		expect(result.attempts).toBe(3);
		const afterBadCall = requests[1]?.messages.at(-1);
		expect(afterBadCall?.role).toBe("user");
		expect(
			typeof afterBadCall?.content === "string" ? [] : afterBadCall?.content,
		).toMatchObject([
			{ type: "tool_result", toolCallId: "call_1", isError: true },
			{
				type: "text",
				text: "Call the tool 'profile' again with corrected input.",
			},
		]);
		expect(requests[2]?.messages.at(-1)).toEqual({
			role: "user",
			content:
				"Your answer did not match the schema: the answer did not call the tool 'profile'. Answer again.",
		});
	});

	it("refuses a provider with neither structured output nor tools", async () => {
		const { polaris } = scripted({ structuredOutput: false, tools: false });
		await expect(
			polaris.extract({ ...userSays, schema: profile }),
		).rejects.toThrow(/does not support structured output/);
	});
});

describe("extract input checks", () => {
	it.each([
		[{ name: "has space" }, /an answer's name is 1 to 64/],
		[{ retries: -1 }, /`retries` must be an integer/],
	])("refuses %j", async (bad, message) => {
		const { polaris, requests } = scripted({});
		const { retries, ...rest } = {
			retries: undefined,
			name: undefined,
			...bad,
		};
		await expect(
			polaris.extract(
				{
					...userSays,
					schema: profile,
					...(rest.name ? { name: rest.name } : {}),
				},
				retries === undefined ? {} : { retries },
			),
		).rejects.toThrow(message);
		expect(requests).toHaveLength(0);
	});
});

describe("extract cost", () => {
	it("adds up the cost of every attempt", async () => {
		const replies = [
			reply('{"canton":"G","borderCommuter":true}'),
			reply('{"canton":"GE","borderCommuter":true}'),
		];
		const polaris = new Polaris({
			default: "main",
			providers: {
				main: () =>
					makeDriver({ chat: async () => replies.shift() ?? reply("") }),
			},
			pricing: { currency: "CHF", models: { m: { input: "1", output: "2" } } },
		});
		const result = await polaris.extract({ ...userSays, schema: profile });
		// Each attempt: 30 input tokens at 1 and 5 output tokens at 2, per million.
		expect(result.cost).toEqual({ amount: "0.00008", currency: "CHF" });
	});
});
