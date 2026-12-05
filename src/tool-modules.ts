/**
 * Tool modules: the files a skill's `tools/` folder and the application's
 * tool folders hold. Each exports a tool, a list of tools, or a function
 * (sync or async) returning one, as `default` or `tools`.
 */

import { extname } from "node:path";
import { isTool, type PolarisTool } from "./tools.js";

const EXTENSIONS = new Set([".js", ".mjs", ".ts", ".mts"]);

/**
 * Is `file` (a base name) a tool module? A file whose name starts with `_` or
 * `.`, a declaration file and a test are not: shared code goes in `_x.ts`.
 */
export function isToolModuleFile(file: string): boolean {
	return (
		EXTENSIONS.has(extname(file)) &&
		!/^[._]/.test(file) &&
		!/\.d\.[mc]?ts$|\.(test|spec)\.[mc]?[jt]s$/.test(file)
	);
}

/**
 * The tools a module exports, or why it has none: `failed to load: ...` or
 * `must export a tool...`. A function that is not itself a tool is called.
 */
export async function importToolModule(
	url: string,
): Promise<PolarisTool[] | string> {
	let exported: unknown;
	try {
		const module: unknown = await import(url);
		exported =
			typeof module === "object" && module !== null
				? (Reflect.get(module, "default") ?? Reflect.get(module, "tools"))
				: undefined;
		if (typeof exported === "function" && !isTool(exported)) {
			exported = await exported();
		}
	} catch (error) {
		return `failed to load: ${error instanceof Error ? error.message : String(error)}`;
	}
	const list: unknown[] = Array.isArray(exported) ? exported : [exported];
	if (list.length === 0 || !list.every(isTool)) {
		return "must export a tool, a list of tools, or a function returning one, as `default` or `tools`";
	}
	return list;
}
