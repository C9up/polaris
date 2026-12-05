/**
 * `@c9up/polaris/skills`: skills given to a run. Only each skill's name and
 * description reach the model at first; it loads a skill when a task calls
 * for it, and the skill's tools come in then. Not loaded by the rest of
 * polaris.
 *
 *   const skills = useSkills([payroll, ...(await readSkills('resources/skills'))])
 *   await polaris.run({
 *     system: skills.system,
 *     messages,
 *     tools: [...tools, ...skills.tools],
 *     inactiveTools: skills.inactiveTools,
 *   })
 */

export {
	MAX_SKILL_FILES,
	type ReadSkillOptions,
	readSkill,
	readSkills,
} from "./folder.js";
export {
	MAX_SKILLS,
	type SkillKit,
	type SkillsOptions,
	useSkills,
} from "./kit.js";
export {
	defineSkill,
	isSkill,
	MAX_SKILL_BYTES,
	MAX_SKILL_DESCRIPTION,
	MAX_SKILL_NAME,
	type PolarisSkill,
	SkillFileError,
	type SkillFiles,
	type SkillSpec,
} from "./skill.js";
