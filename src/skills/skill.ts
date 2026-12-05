/**
 * A skill: instructions for one kind of task, the files they refer to, and
 * the tools they need. Only its name and description reach the model at
 * first; the rest when the model loads it.
 */

import { E_POLARIS_INVALID_REQUEST } from "../errors.js";
import { isTool, type PolarisTool } from "../tools.js";

/** A skill name: lower-case letters, digits and single hyphens, 64 at most. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME = 64;
export const MAX_SKILL_DESCRIPTION = 1024;
/** Bytes of a skill's instructions, and of each file the model reads. */
export const MAX_SKILL_BYTES = 256 * 1024;

/** The files of a skill the model may read, by their path in the skill. */
export interface SkillFiles {
	/** Every file's path, `/`-separated. */
	list(): Promise<readonly string[]>;
	/**
	 * A file's text. Rejects with a {@link SkillFileError}, whose message the
	 * model reads, when the path leaves the skill, names no file, or the file
	 * is too large or not text.
	 */
	read(path: string): Promise<string>;
}

/** A skill as `defineSkill()` or `readSkill()` builds it. */
export interface PolarisSkill {
	readonly name: string;
	readonly description: string;
	readonly instructions: string;
	/** Callable once the model loaded the skill. */
	readonly tools: readonly PolarisTool[];
	readonly files: SkillFiles;
}

export interface SkillSpec {
	/** Lower-case letters, digits and hyphens: `swiss-payroll`. */
	readonly name: string;
	/** What the skill is for, and when to load it: all the model sees at first. */
	readonly description: string;
	/** What the model reads when it loads the skill. */
	readonly instructions: string;
	/** The skill's tools, including an MCP server's (`client.tools`). */
	readonly tools?: readonly PolarisTool[];
	/** Further text the instructions refer to, by path: `{ 'reference/rates.md': '...' }`. */
	readonly files?: Readonly<Record<string, string>>;
}

/** Why a skill's name, description or instructions are refused, if they are. */
export function skillProblem(
	name: unknown,
	description: unknown,
	instructions: unknown,
): string | undefined {
	if (
		typeof name !== "string" ||
		name.length > MAX_SKILL_NAME ||
		!SKILL_NAME.test(name)
	) {
		return `a skill name is 1 to ${MAX_SKILL_NAME} lower-case letters, digits and single hyphens; '${String(name).slice(0, 80)}' is not`;
	}
	if (typeof description !== "string" || description.trim() === "") {
		return `the skill '${name}' has no description`;
	}
	if (description.length > MAX_SKILL_DESCRIPTION) {
		return `the description of the skill '${name}' is longer than ${MAX_SKILL_DESCRIPTION} characters`;
	}
	if (typeof instructions !== "string" || instructions.trim() === "") {
		return `the skill '${name}' has no instructions`;
	}
	if (Buffer.byteLength(instructions, "utf8") > MAX_SKILL_BYTES) {
		return `the instructions of the skill '${name}' are larger than ${MAX_SKILL_BYTES} bytes`;
	}
	return undefined;
}

/** Why a skill's tools are refused, if they are. */
export function toolsProblem(
	name: string,
	tools: readonly unknown[],
): string | undefined {
	const seen = new Set<string>();
	for (const tool of tools) {
		if (!isTool(tool))
			return `the tools of the skill '${name}' must be built by defineTool()`;
		if (seen.has(tool.name))
			return `the skill '${name}' has two tools named '${tool.name}'`;
		seen.add(tool.name);
	}
	return undefined;
}

/**
 * Declare a skill in code:
 *
 *   const payroll = defineSkill({
 *     name: 'swiss-payroll',
 *     description: 'Compute a Swiss payslip. Use it for any salary question.',
 *     instructions: '1. Ask for the canton...',
 *     tools: [socialRates, withholdingTax],
 *     files: { 'reference/avs.md': avsTable },
 *   })
 */
export function defineSkill(spec: SkillSpec): PolarisSkill {
	const tools = spec.tools ?? [];
	const problem =
		skillProblem(spec.name, spec.description, spec.instructions) ??
		toolsProblem(spec.name, tools) ??
		filesProblem(spec.name, spec.files ?? {});
	if (problem !== undefined) throw new E_POLARIS_INVALID_REQUEST([problem]);
	const files = new Map(Object.entries(spec.files ?? {}));
	return {
		name: spec.name,
		description: spec.description.trim(),
		instructions: spec.instructions.trim(),
		tools: [...tools],
		files: {
			list: async () => [...files.keys()].sort(),
			read: async (path) => {
				const text = files.get(path);
				if (text === undefined) {
					throw new SkillFileError(
						`The skill '${spec.name}' has no file '${path.slice(0, 200)}'.`,
					);
				}
				return text;
			},
		},
	};
}

function filesProblem(
	name: string,
	files: Readonly<Record<string, unknown>>,
): string | undefined {
	for (const [path, text] of Object.entries(files)) {
		if (typeof text !== "string")
			return `the file '${path}' of the skill '${name}' is not text`;
		if (Buffer.byteLength(text, "utf8") > MAX_SKILL_BYTES) {
			return `the file '${path}' of the skill '${name}' is larger than ${MAX_SKILL_BYTES} bytes`;
		}
	}
	return undefined;
}

/** A file the model asked for cannot be read: the message is for the model. */
export class SkillFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SkillFileError";
	}
}

/** Whether `value` is a skill built by {@link defineSkill} or `readSkill()`. */
export function isSkill(value: unknown): value is PolarisSkill {
	if (typeof value !== "object" || value === null) return false;
	const files: unknown = Reflect.get(value, "files");
	return (
		typeof Reflect.get(value, "name") === "string" &&
		typeof Reflect.get(value, "description") === "string" &&
		typeof Reflect.get(value, "instructions") === "string" &&
		Array.isArray(Reflect.get(value, "tools")) &&
		typeof files === "object" &&
		files !== null &&
		typeof Reflect.get(files, "read") === "function" &&
		typeof Reflect.get(files, "list") === "function"
	);
}
