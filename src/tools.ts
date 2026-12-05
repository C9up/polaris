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
	/**
	 * Add tools to the run: the model can call them from the run's next
	 * request. A tool already in the run is left as it is; one of the run's
	 * `inactiveTools` becomes callable. Another tool under a name the run
	 * already has, or more than {@link MAX_RUN_TOOLS} tools in all, is refused
	 * with a {@link ToolError}, which the model reads. Outside a run (a tool
	 * executed by hand), it throws that error too.
	 */
	addTools(tools: readonly PolarisTool[]): void;
}

/** What `execute` is given: a run passes `addTools`, a caller may leave it out. */
export type ExecuteContext = Omit<ToolContext, "addTools"> &
	Partial<Pick<ToolContext, "addTools">>;

function outsideRun(): never {
	throw new ToolError("Tools can only be added during a run.");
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
	execute(call: ToolCallPart, context: ExecuteContext): Promise<ToolOutcome>;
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
/** The most tools one run holds, active and inactive. */
export const MAX_RUN_TOOLS = 128;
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
			const handed: ToolContext = {
				toolCallId: context.toolCallId,
				signal: context.signal,
				addTools: context.addTools ?? outsideRun,
			};
			try {
				return {
					ok: true,
					content: toContent(await run(result.value, handed)),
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

/** Whether `value` is a tool built by {@link defineTool}. */
export function isTool(value: unknown): value is PolarisTool {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "name") === "string" &&
		typeof Reflect.get(value, "execute") === "function" &&
		typeof Reflect.get(value, "definition") === "object"
	);
}

/**
 * The tools of one run: those the model may call, those sent but not
 * callable yet (`inactiveTools`), and those added during the current turn,
 * which join the run once the turn is answered, so the calls of one turn all
 * see the same tools.
 */
export class RunTools {
	/** Every tool sent to the model, in the order it is sent. */
	readonly #sent: PolarisTool[] = [];
	readonly #active = new Map<string, PolarisTool>();
	readonly #inactive = new Map<string, PolarisTool>();
	/** Added during the current turn: new tools, and inactive ones made callable. */
	readonly #added = new Map<string, PolarisTool>();
	readonly #activated = new Set<string>();

	constructor(
		active: readonly PolarisTool[],
		inactive: readonly PolarisTool[] = [],
	) {
		for (const [list, into] of [
			[active, this.#active],
			[inactive, this.#inactive],
		] as const) {
			for (const tool of list) {
				if (!isTool(tool)) {
					throw new E_POLARIS_INVALID_REQUEST([
						"a run's tools must be built by `defineTool()`",
					]);
				}
				if (this.#has(tool.name)) {
					throw new E_POLARIS_INVALID_REQUEST([
						`two tools are named '${tool.name}'`,
					]);
				}
				into.set(tool.name, tool);
				this.#sent.push(tool);
			}
		}
		if (this.#sent.length > MAX_RUN_TOOLS) {
			throw new E_POLARIS_INVALID_REQUEST([
				`a run holds at most ${MAX_RUN_TOOLS} tools`,
			]);
		}
	}

	#has(name: string): boolean {
		return this.#active.has(name) || this.#inactive.has(name);
	}

	/** What the next request sends. */
	definitions(): ToolDefinition[] {
		return this.#sent.map((tool) => tool.definition);
	}

	/** The tool a call names, `inactive` when it is not callable yet. */
	find(name: string): PolarisTool | "inactive" | undefined {
		return (
			this.#active.get(name) ??
			(this.#inactive.has(name) ? "inactive" : undefined)
		);
	}

	/**
	 * Take tools a handler added: they join the run at {@link commit}, once
	 * the turn is answered. All of them or none.
	 */
	stage(tools: readonly PolarisTool[]): void {
		if (!Array.isArray(tools) || !tools.every(isTool)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"`addTools` takes tools built by `defineTool()`",
			]);
		}
		const added = new Map<string, PolarisTool>();
		const activated = new Set<string>();
		for (const tool of tools) {
			if (this.#inactive.get(tool.name) === tool) {
				activated.add(tool.name);
				continue;
			}
			const known =
				this.#active.get(tool.name) ??
				this.#inactive.get(tool.name) ??
				this.#added.get(tool.name) ??
				added.get(tool.name);
			if (known === tool) continue;
			if (known !== undefined) {
				throw new ToolError(
					`A tool named '${tool.name}' is already in this run; nothing was added.`,
				);
			}
			added.set(tool.name, tool);
		}
		if (this.#sent.length + this.#added.size + added.size > MAX_RUN_TOOLS) {
			throw new ToolError(
				`This run cannot hold more than ${MAX_RUN_TOOLS} tools; nothing was added.`,
			);
		}
		for (const [name, tool] of added) this.#added.set(name, tool);
		for (const name of activated) this.#activated.add(name);
	}

	/** Let the tools added during the turn into the run. */
	commit(): void {
		for (const name of this.#activated) {
			// Only an inactive tool is activated, and only here does it leave.
			const tool = this.#inactive.get(name) as PolarisTool;
			this.#inactive.delete(name);
			this.#active.set(name, tool);
		}
		for (const [name, tool] of this.#added) {
			this.#active.set(name, tool);
			this.#sent.push(tool);
		}
		this.#activated.clear();
		this.#added.clear();
	}
}

/** Run one call, and answer it. Never rejects. */
export async function runToolCall(
	call: ToolCallPart,
	tools: RunTools,
	signal: AbortSignal,
	onToolError: OnToolError | undefined,
): Promise<ToolResultPart> {
	const tool = tools.find(call.name);
	const outcome: ToolOutcome =
		tool === "inactive"
			? {
					ok: false,
					content: `The tool '${call.name}' is not available yet.`,
					error: new Error(`inactive tool '${call.name}'`),
				}
			: tool
				? await tool.execute(call, {
						toolCallId: call.id,
						signal,
						addTools: (added) => tools.stage(added),
					})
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
	tools: RunTools,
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
