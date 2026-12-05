/**
 * A skill read from a folder: a `SKILL.md` (frontmatter `name` and
 * `description`, then the instructions), the files beside it, which the model
 * may read, and the JS modules of its `tools/` folder. Nothing else in the
 * folder runs: a `scripts/` folder is only text the model can read.
 */

import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { E_POLARIS_INVALID_SKILL } from "../errors.js";
import { isTool, type PolarisTool } from "../tools.js";
import { parseSkillDocument } from "./frontmatter.js";
import {
	MAX_SKILL_BYTES,
	type PolarisSkill,
	SkillFileError,
	type SkillFiles,
	skillProblem,
	toolsProblem,
} from "./skill.js";

/** The most files of a skill listed to the model. */
export const MAX_SKILL_FILES = 500;
const MAX_DEPTH = 8;
const TOOL_MODULE = new Set([".js", ".mjs", ".ts", ".mts"]);

export interface ReadSkillOptions {
	/**
	 * Import the modules of `tools/`, which run in the application's process
	 * like its own code. Default `true`. Pass `false` for a skill you did not
	 * write: the model then gets its instructions and files only.
	 */
	readonly importTools?: boolean;
	/** Tools the application adds to the skill: an MCP server's (`client.tools`)… */
	readonly tools?: readonly PolarisTool[];
}

/**
 * Read the skill in `directory`. Throws `E_POLARIS_INVALID_SKILL` when its
 * `SKILL.md` is missing, too large or lacks `name` or `description`, or when
 * a tool module exports no tools.
 */
export async function readSkill(
	directory: string,
	options: ReadSkillOptions = {},
): Promise<PolarisSkill> {
	const fail = (reason: string): never => {
		throw new E_POLARIS_INVALID_SKILL([directory, reason]);
	};
	const root = await realpath(resolve(directory)).catch(() =>
		fail("the folder does not exist"),
	);
	const document = await readText(join(root, "SKILL.md")).catch(
		(error: unknown) =>
			fail(
				error instanceof SkillFileError ? error.message : "it has no SKILL.md",
			),
	);
	const parsed = parseSkillDocument(document);
	if (parsed === undefined) {
		return fail("SKILL.md does not start with a --- frontmatter");
	}
	const { name, description } = parsed.data;
	const problem = skillProblem(name, description, parsed.body);
	if (
		problem !== undefined ||
		name === undefined ||
		description === undefined
	) {
		return fail(problem ?? "");
	}

	const imported =
		options.importTools === false ? [] : await toolModules(root, fail);
	const tools = [...imported, ...(options.tools ?? [])];
	const toolProblem = toolsProblem(name, tools);
	if (toolProblem !== undefined) fail(toolProblem);

	return {
		name,
		description: description.trim(),
		instructions: parsed.body,
		tools,
		files: folderFiles(root, name),
	};
}

/**
 * Read every skill of `directory`: each sub-folder that holds a `SKILL.md`.
 * Two skills under one name throw `E_POLARIS_INVALID_SKILL`.
 */
export async function readSkills(
	directory: string,
	options: Omit<ReadSkillOptions, "tools"> = {},
): Promise<PolarisSkill[]> {
	const entries = await readdir(directory, { withFileTypes: true }).catch(
		() => {
			throw new E_POLARIS_INVALID_SKILL([
				directory,
				"the folder does not exist",
			]);
		},
	);
	const skills: PolarisSkill[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const folder = join(directory, entry.name);
		const marker = await lstat(join(folder, "SKILL.md")).catch(() => undefined);
		if (marker === undefined) continue;
		const skill = await readSkill(folder, options);
		const twin = skills.find((other) => other.name === skill.name);
		if (twin !== undefined) {
			throw new E_POLARIS_INVALID_SKILL([
				folder,
				`another skill of '${directory}' is named '${skill.name}'`,
			]);
		}
		skills.push(skill);
	}
	return skills;
}

/** The tools exported by the modules of `tools/`, in file order. */
async function toolModules(
	root: string,
	fail: (reason: string) => never,
): Promise<PolarisTool[]> {
	const folder = join(root, "tools");
	let entries: Dirent[];
	try {
		entries = await readdir(folder, { withFileTypes: true });
	} catch {
		return [];
	}
	const tools: PolarisTool[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const file = entry.name;
		if (
			!entry.isFile() ||
			!TOOL_MODULE.has(extname(file)) ||
			/^[._]/.test(file) ||
			/\.d\.[mc]?ts$|\.(test|spec)\.[mc]?[jt]s$/.test(file)
		) {
			continue;
		}
		const url = pathToFileURL(join(folder, file)).href;
		let exported: unknown;
		try {
			const module: unknown = await import(url);
			exported =
				typeof module === "object" && module !== null
					? (Reflect.get(module, "default") ?? Reflect.get(module, "tools"))
					: undefined;
			if (typeof exported === "function" && !isTool(exported))
				exported = await exported();
		} catch (error) {
			return fail(
				`tools/${file} failed to load: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const list: unknown[] = Array.isArray(exported) ? exported : [exported];
		if (list.length === 0 || !list.every(isTool)) {
			return fail(
				`tools/${file} must export a tool, a list of tools, or a function returning one, as \`default\` or \`tools\``,
			);
		}
		tools.push(...list);
	}
	return tools;
}

/** A file's text, if it is a regular file within the size limit. */
async function readText(path: string): Promise<string> {
	const stat = await lstat(path);
	if (!stat.isFile())
		throw new SkillFileError(`'${basename(path)}' is not a file.`);
	if (stat.size > MAX_SKILL_BYTES) {
		throw new SkillFileError(
			`'${basename(path)}' is larger than ${MAX_SKILL_BYTES} bytes.`,
		);
	}
	const bytes = await readFile(path);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new SkillFileError(`'${basename(path)}' is not text.`);
	}
}

/** The files of a skill folder, confined to it. */
function folderFiles(root: string, skill: string): SkillFiles {
	return {
		async list() {
			const found: string[] = [];
			const walk = async (
				folder: string,
				prefix: string,
				depth: number,
			): Promise<void> => {
				if (depth > MAX_DEPTH) return;
				const entries = await readdir(folder, { withFileTypes: true }).catch(
					() => [],
				);
				for (const entry of entries.sort((a, b) =>
					a.name.localeCompare(b.name),
				)) {
					if (found.length >= MAX_SKILL_FILES) return;
					if (entry.name.startsWith(".") || entry.name === "node_modules")
						continue;
					const path = `${prefix}${entry.name}`;
					if (entry.isDirectory())
						await walk(join(folder, entry.name), `${path}/`, depth + 1);
					else if (entry.isFile() && path !== "SKILL.md") found.push(path);
				}
			};
			await walk(root, "", 0);
			return found;
		},
		async read(path) {
			const shown = String(path).slice(0, 200);
			const missing = new SkillFileError(
				`The skill '${skill}' has no file '${shown}'.`,
			);
			if (
				typeof path !== "string" ||
				path === "" ||
				path.includes("\0") ||
				path.includes("\\") ||
				isAbsolute(path) ||
				path.split("/").some((part) => part === ".." || part === "")
			) {
				throw new SkillFileError(
					`'${shown}' is not a path within the skill '${skill}': give it relative, with '/', and no '..'.`,
				);
			}
			// The real path, so a symlink cannot lead out of the skill.
			const real = await realpath(join(root, path)).catch(() => {
				throw missing;
			});
			if (!real.startsWith(`${root}${sep}`)) {
				throw new SkillFileError(
					`'${shown}' leads out of the skill '${skill}'.`,
				);
			}
			return readText(real).catch((error: unknown) => {
				if (error instanceof SkillFileError)
					throw new SkillFileError(
						`${error.message.slice(0, -1)} (skill '${skill}', file '${shown}').`,
					);
				throw missing;
			});
		},
	};
}
