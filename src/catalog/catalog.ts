/**
 * The application's tools and skills, read from `polaris.json`. A run is
 * given them by name; only the modules of the tools asked for are imported.
 *
 *   const tools = await catalog.tools(['canton_rate'])
 *   const skills = useSkills(await catalog.skills(['payroll']))
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { E_POLARIS_INVALID_CATALOG } from "../errors.js";
import { isObject } from "../mcp/rpc.js";
import { type ReadSkillOptions, readSkill } from "../skills/folder.js";
import type { PolarisSkill } from "../skills/skill.js";
import { importToolModule } from "../tool-modules.js";
import type { PolarisTool } from "../tools.js";
import type { CatalogManifest, CatalogSkill, CatalogTool } from "./discover.js";

const REINDEX = "run `ream polaris:index`";

const isEntry = (value: unknown, path: "module" | "folder"): boolean =>
	isObject(value) &&
	typeof value.name === "string" &&
	typeof value.description === "string" &&
	typeof value[path] === "string";

function isManifest(value: unknown): value is CatalogManifest {
	return (
		isObject(value) &&
		value.version === 1 &&
		Array.isArray(value.tools) &&
		value.tools.every((entry) => isEntry(entry, "module")) &&
		Array.isArray(value.skills) &&
		value.skills.every((entry) => isEntry(entry, "folder"))
	);
}

/**
 * A module's path as written, or its build output: in a build, `polaris.json`
 * is copied beside the compiled code, where `x.ts` became `x.js`.
 */
function compiled(path: string): string {
	if (existsSync(path)) return path;
	const built = path.replace(/\.ts$/, ".js").replace(/\.mts$/, ".mjs");
	return existsSync(built) ? built : path;
}

export class Catalog {
	readonly #manifest: CatalogManifest;
	readonly #base: string;
	/** The manifest's path, for messages; `undefined` when there was none. */
	readonly #path: string | undefined;
	readonly #modules = new Map<string, Promise<PolarisTool[]>>();

	/** Paths in `manifest` are relative to `base`. */
	constructor(manifest: CatalogManifest, base: string, path?: string) {
		this.#manifest = manifest;
		this.#base = base;
		this.#path = path;
	}

	/**
	 * Read a manifest. A file that does not exist gives an empty catalog,
	 * which says so when a name is asked of it; one that is not a manifest
	 * throws `E_POLARIS_INVALID_CATALOG`.
	 */
	static async read(path: string): Promise<Catalog> {
		const absolute = resolve(path);
		let text: string;
		try {
			text = await readFile(absolute, "utf8");
		} catch {
			return new Catalog(
				{ version: 1, tools: [], skills: [] },
				dirname(absolute),
			);
		}
		let manifest: unknown;
		try {
			manifest = JSON.parse(text);
		} catch {
			manifest = undefined;
		}
		if (!isManifest(manifest)) {
			throw new E_POLARIS_INVALID_CATALOG([
				`'${path}' is not a polaris manifest; ${REINDEX}`,
			]);
		}
		return new Catalog(manifest, dirname(absolute), path);
	}

	/** The tools found, by name and description, without importing them. */
	get toolList(): readonly CatalogTool[] {
		return this.#manifest.tools;
	}

	/** The skills found, by name and description, without reading them. */
	get skillList(): readonly CatalogSkill[] {
		return this.#manifest.skills;
	}

	#missing(kind: "tool" | "skill", name: string): never {
		const where =
			this.#path === undefined
				? `no manifest was found; ${REINDEX}`
				: `'${this.#path}' lists none; ${REINDEX} after adding one`;
		throw new E_POLARIS_INVALID_CATALOG([
			`no ${kind} is named '${name.slice(0, 64)}': ${where}`,
		]);
	}

	/**
	 * The tools named, in that order; all of them when no name is given. Each
	 * module is imported once, on the first call that needs it.
	 */
	async tools(names?: readonly string[]): Promise<PolarisTool[]> {
		const entries =
			names === undefined
				? this.#manifest.tools
				: names.map(
						(name) =>
							this.#manifest.tools.find((tool) => tool.name === name) ??
							this.#missing("tool", name),
					);
		const tools: PolarisTool[] = [];
		for (const entry of entries) {
			const exported = await this.#module(entry.module);
			const tool = exported.find((item) => item.name === entry.name);
			if (tool === undefined) {
				throw new E_POLARIS_INVALID_CATALOG([
					`'${entry.module}' no longer exports the tool '${entry.name}'; ${REINDEX}`,
				]);
			}
			tools.push(tool);
		}
		return tools;
	}

	#module(module: string): Promise<PolarisTool[]> {
		let loading = this.#modules.get(module);
		if (loading === undefined) {
			const url = pathToFileURL(compiled(resolve(this.#base, module))).href;
			loading = importToolModule(url).then((found) => {
				if (typeof found === "string") {
					throw new E_POLARIS_INVALID_CATALOG([`'${module}' ${found}`]);
				}
				return found;
			});
			// A failed import is tried again on the next call, not remembered.
			loading.catch(() => this.#modules.delete(module));
			this.#modules.set(module, loading);
		}
		return loading;
	}

	/**
	 * The skills named, in that order; all of them when no name is given.
	 * Each is read from its folder on every call (see `readSkill`).
	 */
	async skills(
		names?: readonly string[],
		options?: ReadSkillOptions,
	): Promise<PolarisSkill[]> {
		const entries =
			names === undefined
				? this.#manifest.skills
				: names.map(
						(name) =>
							this.#manifest.skills.find((skill) => skill.name === name) ??
							this.#missing("skill", name),
					);
		return Promise.all(
			entries.map((entry) =>
				readSkill(resolve(this.#base, entry.folder), options),
			),
		);
	}
}
