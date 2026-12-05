/**
 * Skills given to a run: their names and descriptions in the system prompt,
 * a `load_skill` tool that returns a skill's instructions and lets its tools
 * in, and a `read_skill_file` tool for the files the instructions refer to.
 */

import { E_POLARIS_INVALID_REQUEST } from "../errors.js";
import { defineTool, type PolarisTool, ToolError } from "../tools.js";
import { isSkill, type PolarisSkill, SkillFileError } from "./skill.js";

/** The most skills one run is given. */
export const MAX_SKILLS = 64;

export interface SkillsOptions {
	/**
	 * When the skills' tools are sent to the model. `when-loaded` (default):
	 * from the request after the model loaded the skill. `from-start`: from
	 * the first request, but not callable until then, so the tools sent never
	 * change and a cached prompt prefix stays valid.
	 */
	readonly sendTools?: "when-loaded" | "from-start";
}

/** What to give a run: put `system` in its system prompt, and the tools in. */
export interface SkillKit {
	/** The skills' names and descriptions, and how to load one. */
	readonly system: string;
	/** `load_skill` and `read_skill_file`: give them to `tools`. */
	readonly tools: readonly PolarisTool[];
	/** The skills' tools, with `sendTools: 'from-start'`: give them to `inactiveTools`. */
	readonly inactiveTools: readonly PolarisTool[];
	readonly skills: readonly PolarisSkill[];
}

const RESERVED = new Set(["load_skill", "read_skill_file"]);

/**
 *   const skills = useSkills([payroll, await readSkill('resources/skills/vat')])
 *   await polaris.run({
 *     system: `${prompt}\n\n${skills.system}`,
 *     messages,
 *     tools: [...tools, ...skills.tools],
 *     inactiveTools: skills.inactiveTools,
 *   })
 */
export function useSkills(
	skills: readonly PolarisSkill[],
	options: SkillsOptions = {},
): SkillKit {
	const byName = new Map<string, PolarisSkill>();
	const owner = new Map<string, string>();
	for (const skill of skills) {
		if (!isSkill(skill)) {
			throw new E_POLARIS_INVALID_REQUEST([
				"skills must be built by defineSkill() or readSkill()",
			]);
		}
		if (byName.has(skill.name)) {
			throw new E_POLARIS_INVALID_REQUEST([
				`two skills are named '${skill.name}'`,
			]);
		}
		byName.set(skill.name, skill);
		for (const tool of skill.tools) {
			const other = RESERVED.has(tool.name) ? "polaris" : owner.get(tool.name);
			if (other !== undefined) {
				throw new E_POLARIS_INVALID_REQUEST([
					`the skill '${skill.name}' has a tool named '${tool.name}', as ${other === "polaris" ? "polaris does" : `the skill '${other}' does`}`,
				]);
			}
			owner.set(tool.name, skill.name);
		}
	}
	if (byName.size === 0) {
		throw new E_POLARIS_INVALID_REQUEST(["useSkills() needs a skill"]);
	}
	if (byName.size > MAX_SKILLS) {
		throw new E_POLARIS_INVALID_REQUEST([
			`a run is given at most ${MAX_SKILLS} skills`,
		]);
	}
	const names = [...byName.keys()];
	const find = (name: string): PolarisSkill => {
		const skill = byName.get(name);
		if (skill === undefined) {
			throw new ToolError(
				`There is no skill named '${name.slice(0, 64)}'. The skills are: ${names.join(", ")}.`,
			);
		}
		return skill;
	};

	const loadSkill = defineTool<{ name: string }>({
		name: "load_skill",
		description:
			"Load a skill: returns its instructions, and makes its tools available from your next turn. Load the skill whose description matches the task before doing the task.",
		inputSchema: {
			type: "object",
			properties: { name: { type: "string", enum: names } },
			required: ["name"],
		},
		run: async ({ name }, context) => {
			const skill = find(name);
			if (skill.tools.length > 0) context.addTools(skill.tools);
			const files = await skill.files.list().catch(() => []);
			const parts = [
				`<skill name="${skill.name}">\n${skill.instructions}\n</skill>`,
			];
			if (files.length > 0) {
				parts.push(
					`Files of this skill, to read with read_skill_file when the instructions call for them:\n${files.map((file) => `- ${file}`).join("\n")}`,
				);
			}
			if (skill.tools.length > 0) {
				parts.push(
					`Tools available from your next turn: ${skill.tools.map((tool) => tool.name).join(", ")}.`,
				);
			}
			return parts.join("\n\n");
		},
	});

	const readSkillFile = defineTool<{ skill: string; path: string }>({
		name: "read_skill_file",
		description:
			"Read a file of a skill, by its path in the skill as load_skill listed it (`reference/rates.md`). Its scripts are text to read, never to run.",
		inputSchema: {
			type: "object",
			properties: {
				skill: { type: "string", enum: names },
				path: { type: "string" },
			},
			required: ["skill", "path"],
		},
		run: async ({ skill, path }) => {
			try {
				return await find(skill).files.read(path);
			} catch (error) {
				if (error instanceof SkillFileError) throw new ToolError(error.message);
				throw error;
			}
		},
	});

	const system = [
		"You have skills: instructions for some kinds of task, loaded when needed. When a task matches a skill's description, call load_skill with its name before doing the task, then follow its instructions.",
		"",
		"Skills:",
		...[...byName.values()].map(
			(skill) => `- ${skill.name}: ${skill.description.replace(/\s+/g, " ")}`,
		),
	].join("\n");

	return {
		system,
		tools: [loadSkill, readSkillFile],
		inactiveTools:
			options.sendTools === "from-start"
				? [...byName.values()].flatMap((skill) => skill.tools)
				: [],
		skills: [...byName.values()],
	};
}
