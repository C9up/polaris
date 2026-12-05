/**
 * Finding the application's tools and skills by convention: the folders and
 * files its glob patterns match. `ream polaris:index` runs this at build and
 * writes the result, `polaris.json`, so the running application reads a list
 * instead of importing every tool module to learn its name.
 */

import type { Dirent } from "node:fs";
import { glob, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { pathToFileURL } from "node:url";
import { E_POLARIS_INVALID_CATALOG } from "../errors.js";
import { readSkill } from "../skills/folder.js";
import { importToolModule, isToolModuleFile } from "../tool-modules.js";

/** `catalog` in `config/polaris.ts`. Paths are relative to the application. */
export interface CatalogConfig {
	/**
	 * Glob patterns of tool folders or tool files. A folder holds tool
	 * modules; a file is one. Default `['app/tools']`; a modular application
	 * names its modules: `['app/modules/*\/tools', 'app/modules/*\/http/*_tool.ts']`.
	 */
	readonly tools?: readonly string[];
	/**
	 * Glob patterns of skill folders: a folder with a `SKILL.md` is a skill,
	 * another holds skills, one per sub-folder. Default `['resources/skills']`.
	 */
	readonly skills?: readonly string[];
	/** Where `ream polaris:index` writes the list. Default `polaris.json`. */
	readonly manifest?: string;
}

export const DEFAULT_TOOL_PATTERNS: readonly string[] = ["app/tools"];
export const DEFAULT_SKILL_PATTERNS: readonly string[] = ["resources/skills"];
export const DEFAULT_MANIFEST = "polaris.json";

/** What `polaris.json` holds. Paths are relative to it, with `/`. */
export interface CatalogManifest {
	readonly version: 1;
	readonly tools: readonly CatalogTool[];
	readonly skills: readonly CatalogSkill[];
}

export interface CatalogTool {
	readonly name: string;
	readonly description: string;
	/** The module that exports it. */
	readonly module: string;
}

export interface CatalogSkill {
	readonly name: string;
	readonly description: string;
	/** The folder that holds its `SKILL.md`. */
	readonly folder: string;
}

export interface IndexCatalogOptions extends CatalogConfig {
	/** The application's root. Default the current directory. */
	readonly root?: string;
}

/** A path relative to `from`, with `/`. */
function relativePath(from: string, to: string): string {
	return relative(from, to).split(sep).join("/");
}

/** The paths `pattern` matches under `root`, sorted, absolute. */
async function matches(root: string, pattern: string): Promise<string[]> {
	if (
		pattern.trim() === "" ||
		isAbsolute(pattern) ||
		pattern.split(/[\\/]/).includes("..")
	) {
		throw new E_POLARIS_INVALID_CATALOG([
			`the pattern '${pattern}' must be a path within the application`,
		]);
	}
	const found: string[] = [];
	for await (const entry of glob(pattern, { cwd: root })) {
		found.push(join(root, entry));
	}
	return found.sort();
}

const isDirectory = async (path: string): Promise<boolean> =>
	(await lstat(path)).isDirectory();

async function subfolders(folder: string): Promise<Dirent[]> {
	const entries = await readdir(folder, { withFileTypes: true });
	return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/** The tool modules the patterns lead to, each once, in pattern order. */
async function toolFiles(
	root: string,
	patterns: readonly string[],
): Promise<string[]> {
	const files = new Set<string>();
	for (const pattern of patterns) {
		for (const path of await matches(root, pattern)) {
			if (await isDirectory(path)) {
				for (const entry of await subfolders(path)) {
					if (entry.isFile() && isToolModuleFile(entry.name)) {
						files.add(join(path, entry.name));
					}
				}
			} else if (isToolModuleFile(basename(path))) {
				files.add(path);
			}
		}
	}
	return [...files];
}

/** The skill folders the patterns lead to, each once. */
async function skillFolders(
	root: string,
	patterns: readonly string[],
): Promise<string[]> {
	const folders = new Set<string>();
	const hasSkill = (folder: string) =>
		lstat(join(folder, "SKILL.md")).then(
			() => true,
			() => false,
		);
	for (const pattern of patterns) {
		for (const path of await matches(root, pattern)) {
			if (!(await isDirectory(path))) continue;
			if (await hasSkill(path)) {
				folders.add(path);
				continue;
			}
			for (const entry of await subfolders(path)) {
				const folder = join(path, entry.name);
				if (
					entry.isDirectory() &&
					!entry.name.startsWith(".") &&
					(await hasSkill(folder))
				) {
					folders.add(folder);
				}
			}
		}
	}
	return [...folders];
}

/**
 * Find the tools and skills the patterns lead to, importing each tool module
 * and reading each `SKILL.md` once. Throws `E_POLARIS_INVALID_CATALOG` when a
 * module exports no tools, or when two tools or two skills share a name,
 * naming both files; `E_POLARIS_INVALID_SKILL` for a skill folder that
 * cannot be read. Paths in the result are relative to `base`.
 */
export async function indexCatalog(
	options: IndexCatalogOptions = {},
	base?: string,
): Promise<CatalogManifest> {
	const root = resolve(options.root ?? ".");
	const from = base ?? root;
	const tools: CatalogTool[] = [];
	const toolFile = new Map<string, string>();
	for (const file of await toolFiles(
		root,
		options.tools ?? DEFAULT_TOOL_PATTERNS,
	)) {
		const shown = relativePath(root, file);
		const found = await importToolModule(pathToFileURL(file).href);
		if (typeof found === "string") {
			throw new E_POLARIS_INVALID_CATALOG([`'${shown}' ${found}`]);
		}
		for (const tool of found) {
			const other = toolFile.get(tool.name);
			if (other !== undefined) {
				throw new E_POLARIS_INVALID_CATALOG([
					`two tools are named '${tool.name}': in '${other}' and in '${shown}'`,
				]);
			}
			toolFile.set(tool.name, shown);
			tools.push({
				name: tool.name,
				description: tool.definition.description,
				module: relativePath(from, file),
			});
		}
	}

	const skills: CatalogSkill[] = [];
	const skillFolder = new Map<string, string>();
	for (const folder of await skillFolders(
		root,
		options.skills ?? DEFAULT_SKILL_PATTERNS,
	)) {
		const shown = relativePath(root, folder);
		const skill = await readSkill(folder);
		const other = skillFolder.get(skill.name);
		if (other !== undefined) {
			throw new E_POLARIS_INVALID_CATALOG([
				`two skills are named '${skill.name}': in '${other}' and in '${shown}'`,
			]);
		}
		skillFolder.set(skill.name, shown);
		skills.push({
			name: skill.name,
			description: skill.description,
			folder: relativePath(from, folder),
		});
	}
	return { version: 1, tools, skills };
}

/**
 * {@link indexCatalog}, written to the manifest (`polaris.json` at the root
 * unless `manifest` says otherwise). Returns the manifest and its path.
 */
export async function writeCatalog(
	options: IndexCatalogOptions = {},
): Promise<{ manifest: CatalogManifest; path: string }> {
	const root = resolve(options.root ?? ".");
	const path = resolve(root, options.manifest ?? DEFAULT_MANIFEST);
	const manifest = await indexCatalog(options, dirname(path));
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
	return { manifest, path };
}
