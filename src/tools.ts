/**
 * Tools the model may call, and the loop that runs them.
 *
 * A tool's input is described by a {@link StandardSchema} (a rune schema,
 * `rune.create({...})`, is one), or by a plain JSON Schema (`inputSchema`).
 */

import {
	E_POLARIS_INVALID_REQUEST,
	E_POLARIS_TOO_MANY_STEPS,
	E_POLARIS_TOO_MANY_TOOL_CALLS,
} from "./errors.js";
import { jsonSchema } from "./json-schema.js";
import {
	describeIssues,
	objectJsonSchema,
	type SchemaOutput,
	type SchemaResult,
	type StandardSchema,
} from "./schema.js";
import type {
	JsonSchema,
	ToolCallPart,
	ToolDefinition,
	ToolResultPart,
} from "./types.js";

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

export interface ToolSpec<S extends StandardSchema> {
	readonly name: string;
	readonly description: string;
	readonly schema: S;
	/**
	 * Runs once the input passed the schema. A string goes to the model as it
	 * is; anything else is sent as JSON.
	 */
	run(input: SchemaOutput<S>, context: ToolContext): unknown;
}

/**
 * A tool whose input is described by a plain JSON Schema, checked by polaris
 * (see {@link jsonSchema} for the keywords it checks). `I` is what the input
 * is typed as.
 */
export interface JsonSchemaToolSpec<I = Record<string, unknown>> {
	readonly name: string;
	readonly description: string;
	/** An object schema: `{ type: 'object', properties: {...}, required: [...] }`. */
	readonly inputSchema: JsonSchema;
	run(input: I, context: ToolContext): unknown;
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
 *
 * or by a plain JSON Schema, as an MCP server or a skill gives it:
 *
 *   defineTool({
 *     name: 'canton_rule',
 *     description: 'Look up a tax rule for a Swiss canton',
 *     inputSchema: { type: 'object', properties: { canton: { type: 'string' } }, required: ['canton'] },
 *     run: async ({ canton }) => rules.find(String(canton)),
 *   })
 */
export function defineTool<S extends StandardSchema>(
	spec: ToolSpec<S>,
): PolarisTool;
export function defineTool<I = Record<string, unknown>>(
	spec: JsonSchemaToolSpec<I>,
): PolarisTool;
export function defineTool(
	spec: ToolSpec<StandardSchema> | JsonSchemaToolSpec<unknown>,
): PolarisTool {
	if (!TOOL_NAME.test(spec.name)) {
		throw new E_POLARIS_INVALID_REQUEST([
			`a tool name is 1 to 64 letters, digits, '_' or '-'; '${spec.name}' is not`,
		]);
	}
	const label = `tool '${spec.name}'`;
	const hasSchema = "schema" in spec && spec.schema !== undefined;
	const hasInputSchema =
		"inputSchema" in spec && spec.inputSchema !== undefined;
	if (hasSchema === hasInputSchema) {
		throw new E_POLARIS_INVALID_REQUEST([
			`${label} takes one of \`schema\` (a Standard Schema) and \`inputSchema\` (a JSON Schema)`,
		]);
	}
	const schema: StandardSchema = hasSchema
		? (spec as ToolSpec<StandardSchema>).schema
		: jsonSchema((spec as JsonSchemaToolSpec<unknown>).inputSchema, label);
	const standard = schema["~standard"];
	const inputSchema = objectJsonSchema(schema, label);
	const run = spec.run as (input: unknown, context: ToolContext) => unknown;

	return {
		name: spec.name,
		definition: { name: spec.name, description: spec.description, inputSchema },
		async execute(call, context) {
			let result: SchemaResult<unknown>;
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
					content: toContent(await run(result.value, context)),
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

function toContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	return JSON.stringify(value);
}

/** Called with every failed tool call, and the error the model does not see. */
export type OnToolError = (error: unknown, call: ToolCallPart) => void;

/** Run one call, and answer it. Never rejects. */
export async function runToolCall(
	call: ToolCallPart,
	tools: ReadonlyMap<string, PolarisTool>,
	signal: AbortSignal,
	onToolError: OnToolError | undefined,
): Promise<ToolResultPart> {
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
}

/** Run every call of one turn, at once, and answer them in one message. */
export function runToolCalls(
	calls: readonly ToolCallPart[],
	tools: ReadonlyMap<string, PolarisTool>,
	signal: AbortSignal,
	onToolError: OnToolError | undefined,
): Promise<ToolResultPart[]> {
	return Promise.all(
		calls.map((call) => runToolCall(call, tools, signal, onToolError)),
	);
}

/** The error a run raises when it is still calling tools at its last step. */
export function tooManySteps(maxSteps: number): Error {
	return new E_POLARIS_TOO_MANY_STEPS([maxSteps]);
}

/** Refuse a reply that calls more tools than `maxToolCalls`, before any runs. */
export function checkToolCalls(
	calls: readonly unknown[],
	maxToolCalls: number,
): void {
	if (calls.length > maxToolCalls) {
		throw new E_POLARIS_TOO_MANY_TOOL_CALLS([calls.length, maxToolCalls]);
	}
}
