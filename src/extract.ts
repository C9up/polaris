/**
 * A structured answer: one JSON value matching a schema, checked by it.
 *
 * The schema goes to the provider's own structured-output mode when it has
 * one, and otherwise through a tool the model is asked to call. Either way the
 * answer is validated by the schema itself before it is returned, and an
 * answer that fails goes back to the model with the schema's issues.
 */

import type { Cost } from "./cost.js";
import {
	E_POLARIS_INVALID_OUTPUT,
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_UNSUPPORTED,
} from "./errors.js";
import { addCost } from "./meter.js";
import { addUsage, NO_USAGE } from "./response.js";
import {
	describeIssues,
	objectJsonSchema,
	type SchemaIssue,
	type SchemaOutput,
	type SchemaResult,
	type StandardSchema,
} from "./schema.js";
import type {
	ChatRequest,
	ChatResponse,
	DriverFeatures,
	Message,
	ToolCallPart,
	Usage,
} from "./types.js";

/** A request whose answer is one value of `schema`. */
export type ExtractRequest<S extends StandardSchema> = Omit<
	ChatRequest,
	"output" | "tools" | "toolChoice"
> & {
	readonly schema: S;
	/** The answer's name, sent to the provider. Default `result`. */
	readonly name?: string;
	readonly description?: string;
};

export interface ExtractResult<T> {
	/** The answer, as the schema returned it. */
	readonly value: T;
	/** The provider's last reply. */
	readonly response: ChatResponse;
	/** Requests sent: 1, or more when an answer failed the schema. */
	readonly attempts: number;
	/** Tokens of every request, added up. */
	readonly usage: Usage;
	/** What every request cost, added up, when each one is priced. */
	readonly cost?: Cost;
}

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Ask until the answer passes `schema`, `retries` more times at most.
 * `send` is the client's `chat`, with the call's options already bound.
 */
export async function extract<S extends StandardSchema>(
	request: ExtractRequest<S>,
	retries: number,
	features: DriverFeatures & { readonly provider: string },
	send: (request: ChatRequest) => Promise<ChatResponse>,
): Promise<ExtractResult<SchemaOutput<S>>> {
	const { schema, name: answerName, description, ...chat } = request;
	const name = answerName ?? "result";
	if (!NAME.test(name)) {
		throw new E_POLARIS_INVALID_REQUEST([
			`an answer's name is 1 to 64 letters, digits, '_' or '-'; '${name}' is not`,
		]);
	}
	const viaTool = !features.structuredOutput;
	if (viaTool && !features.tools) {
		throw new E_POLARIS_UNSUPPORTED([features.provider, "structured output"]);
	}
	const jsonSchema = objectJsonSchema(request.schema, "the answer");
	const base: ChatRequest = viaTool
		? {
				...chat,
				system: [
					chat.system,
					`Answer by calling the tool '${name}' with the result.`,
				]
					.filter((part) => part !== undefined && part !== "")
					.join("\n\n"),
				tools: [
					{
						name,
						description: description ?? "Return the result.",
						inputSchema: jsonSchema,
					},
				],
				toolChoice: "auto",
			}
		: {
				...chat,
				output: {
					name,
					schema: jsonSchema,
					...(description !== undefined ? { description } : {}),
				},
			};

	const messages: Message[] = [...request.messages];
	let usage: Usage = NO_USAGE;
	let cost: Cost | undefined;
	let priced = true;
	let issues: readonly SchemaIssue[] = [];

	for (let attempt = 1; attempt <= retries + 1; attempt++) {
		const response = await send({ ...base, messages: [...messages] });
		usage = addUsage(usage, response.usage);
		cost = addCost(cost, response.cost);
		priced = priced && response.cost !== undefined;
		// An answer the provider refused or cut short will not get better by
		// asking again the same way.
		if (response.stopReason === "refusal") {
			throw new E_POLARIS_INVALID_OUTPUT([
				features.provider,
				"the provider refused to answer",
			]);
		}
		if (response.stopReason === "max_tokens") {
			throw new E_POLARIS_INVALID_OUTPUT([
				features.provider,
				"the answer was cut at the output limit; raise maxTokens",
			]);
		}

		const call = viaTool
			? response.toolCalls.find((candidate) => candidate.name === name)
			: undefined;
		const candidate = read(response, viaTool, call, name);
		const result: SchemaResult<SchemaOutput<S>> =
			"issues" in candidate
				? candidate
				: await schema["~standard"].validate(candidate.value);
		if (result.issues === undefined) {
			return {
				value: result.value,
				response,
				attempts: attempt,
				usage,
				...(priced && cost !== undefined ? { cost } : {}),
			};
		}

		issues = result.issues;
		messages.push(response.message, feedback(issues, call, name));
	}

	throw new E_POLARIS_INVALID_OUTPUT(
		[
			features.provider,
			`the answer did not match the schema after ${retries + 1} attempts: ${describeIssues(issues)}`,
		],
		{ cause: { issues } },
	);
}

/** The value the reply holds, or why it holds none. */
function read(
	response: ChatResponse,
	viaTool: boolean,
	call: ToolCallPart | undefined,
	name: string,
): { readonly value: unknown } | { readonly issues: readonly SchemaIssue[] } {
	if (viaTool) {
		return call
			? { value: call.input }
			: { issues: [{ message: `the answer did not call the tool '${name}'` }] };
	}
	try {
		return { value: JSON.parse(response.text) };
	} catch {
		return { issues: [{ message: "the answer is not valid JSON" }] };
	}
}

/** What the model is told about an answer that failed, to try again. */
function feedback(
	issues: readonly SchemaIssue[],
	call: ToolCallPart | undefined,
	name: string,
): Message {
	const problems = describeIssues(issues);
	if (call) {
		return {
			role: "user",
			content: [
				{
					type: "tool_result",
					toolCallId: call.id,
					content: `Invalid input: ${problems}`,
					isError: true,
				},
				{
					type: "text",
					text: `Call the tool '${name}' again with corrected input.`,
				},
			],
		};
	}
	return {
		role: "user",
		content: `Your answer did not match the schema: ${problems}. Answer again.`,
	};
}
