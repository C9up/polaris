/**
 * Tools the model may call, and the loop that runs them.
 *
 * A tool's input is described by a schema that speaks Standard Schema v1 for
 * validation and Standard JSON Schema v1 for its JSON Schema: a rune schema
 * (`rune.create({...})`) is one, and so is a schema from another library that
 * implements both. polaris imports no validation library.
 */

import {
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_TOO_MANY_STEPS,
} from "./errors.js";
import type {
	JsonSchema,
	ToolCallPart,
	ToolDefinition,
	ToolResultPart,
} from "./types.js";

/** One problem a schema found in a value. */
export interface SchemaIssue {
	readonly message: string;
	readonly path?: readonly unknown[];
}

/** What a Standard Schema's `validate` answers. */
export type SchemaResult<Output> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: readonly SchemaIssue[] };

/**
 * The slice of Standard Schema v1 and Standard JSON Schema v1 polaris uses.
 * rune's validators carry both.
 */
export interface ToolSchema<Output = unknown> {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		validate(
			value: unknown,
		): SchemaResult<Output> | Promise<SchemaResult<Output>>;
		readonly jsonSchema: {
			input(options?: { readonly target?: string }): Record<string, unknown>;
		};
	};
}

/** The value a schema hands back once it accepted the input. */
export type SchemaOutput<S extends ToolSchema> = Extract<
	Awaited<ReturnType<S["~standard"]["validate"]>>,
	{ readonly value: unknown }
>["value"];

/** What a tool's handler is given besides its input. */
export interface ToolContext {
	/** The call's id, as the model gave it. */
	readonly toolCallId: string;
	/** Aborted when the run is cancelled or runs out of time. */
	readonly signal: AbortSignal;
}

/**
 * An error whose message the model may read. Throw it from a handler to tell
 * the model what went wrong ("No canton named 'Genf'"); every other error
 * reaches the model as a bare "the tool failed", so its message, stack and
 * whatever secret it carries stay on the server.
 */
export class ToolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolError";
	}
}

/** A tool as `defineTool()` builds it. */
export interface PolarisTool {
	readonly name: string;
	/** What is sent to the model. */
	readonly definition: ToolDefinition;
	/** Validate the model's input, then run the handler. Never throws. */
	execute(call: ToolCallPart, context: ToolContext): Promise<ToolOutcome>;
}

/** How one tool call went. */
export type ToolOutcome =
	| { readonly ok: true; readonly content: string }
	| {
			readonly ok: false;
			readonly content: string;
			/** What failed, for the application's logs. Never shown to the model. */
			readonly error: unknown;
	  };

export interface ToolSpec<S extends ToolSchema> {
	readonly name: string;
	readonly description: string;
	readonly schema: S;
	/**
	 * Runs once the input passed the schema. A string goes to the model as it
	 * is; anything else is sent as JSON.
	 */
	run(input: SchemaOutput<S>, context: ToolContext): unknown;
}

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const FAILED = "The tool failed.";

/**
 * Declare a tool. Its input is typed by its schema:
 *
 *   const lookup = defineTool({
 *     name: 'canton_rule',
 *     description: 'Look up a tax rule for a Swiss canton',
 *     schema: rune.create({ canton: rune.string() }),
 *     run: async ({ canton }) => rules.find(canton),
 *   })
 */
export function defineTool<S extends ToolSchema>(
	spec: ToolSpec<S>,
): PolarisTool {
	if (!TOOL_NAME.test(spec.name)) {
		throw new E_POLARIS_INVALID_REQUEST([
			`a tool name is 1 to 64 letters, digits, '_' or '-'; '${spec.name}' is not`,
		]);
	}
	const standard = spec.schema["~standard"];
	if (
		standard?.version !== 1 ||
		typeof standard.validate !== "function" ||
		typeof standard.jsonSchema?.input !== "function"
	) {
		throw new E_POLARIS_INVALID_REQUEST([
			`the schema of tool '${spec.name}' must implement Standard Schema v1 and Standard JSON Schema v1 (a rune schema does)`,
		]);
	}
	// `$schema` names the dialect; a tool schema is read without it, and some
	// providers refuse keys they do not expect.
	const inputSchema: JsonSchema = Object.fromEntries(
		Object.entries(standard.jsonSchema.input()).filter(
			([key]) => key !== "$schema",
		),
	);
	if (inputSchema.type !== "object") {
		throw new E_POLARIS_INVALID_REQUEST([
			`the schema of tool '${spec.name}' must describe an object`,
		]);
	}

	return {
		name: spec.name,
		definition: { name: spec.name, description: spec.description, inputSchema },
		async execute(call, context) {
			let result: SchemaResult<SchemaOutput<S>>;
			try {
				result = await standard.validate(call.input);
			} catch (error) {
				return { ok: false, content: FAILED, error };
			}
			if (result.issues !== undefined) {
				return {
					ok: false,
					content: `Invalid input: ${describeIssues(result.issues)}`,
					error: result.issues,
				};
			}
			try {
				return {
					ok: true,
					content: toContent(await spec.run(result.value, context)),
				};
			} catch (error) {
				return {
					ok: false,
					content: error instanceof ToolError ? error.message : FAILED,
					error,
				};
			}
		},
	};
}

function describeIssues(issues: readonly SchemaIssue[]): string {
	return issues
		.map((issue) => {
			const path = (issue.path ?? [])
				.map((segment) =>
					typeof segment === "object" && segment !== null && "key" in segment
						? String(segment.key)
						: String(segment),
				)
				.join(".");
			return path === "" ? issue.message : `${path}: ${issue.message}`;
		})
		.join("; ");
}

function toContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	return JSON.stringify(value);
}

/** Run every call of one turn, at once, and answer them in one message. */
export async function runToolCalls(
	calls: readonly ToolCallPart[],
	tools: ReadonlyMap<string, PolarisTool>,
	signal: AbortSignal,
	onToolError: ((error: unknown, call: ToolCallPart) => void) | undefined,
): Promise<ToolResultPart[]> {
	return Promise.all(
		calls.map(async (call): Promise<ToolResultPart> => {
			const tool = tools.get(call.name);
			const outcome: ToolOutcome = tool
				? await tool.execute(call, { toolCallId: call.id, signal })
				: {
						ok: false,
						content: `There is no tool named '${call.name}'.`,
						error: new Error(`unknown tool '${call.name}'`),
					};
			if (!outcome.ok) onToolError?.(outcome.error, call);
			return {
				type: "tool_result",
				toolCallId: call.id,
				content: outcome.content,
				...(outcome.ok ? {} : { isError: true }),
			};
		}),
	);
}

/** The error a run raises when it is still calling tools at its last step. */
export function tooManySteps(maxSteps: number): Error {
	return new E_POLARIS_TOO_MANY_STEPS([maxSteps]);
}
