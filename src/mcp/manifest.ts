/**
 * `tools.json`: the application's tools as an outside agent lists them, read
 * without importing a tool module (as `commands.json` is for commands).
 * `ream mcp:serve` answers `initialize` and `tools/list` from it, and starts
 * the worker it names for the first call.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "../types.js";
import { loadTools, moduleUrl, ToolHost } from "./host.js";
import { WORKER_PROTOCOL } from "./worker.js";

/** What `tools.json` holds. */
export interface ToolsManifest {
	/** The manifest's format. */
	readonly version: 1;
	/** The worker protocol the `worker` speaks. */
	readonly protocol: typeof WORKER_PROTOCOL;
	/** The module that exports the tools, relative to the manifest. */
	readonly module: string;
	/** The worker to start, relative to the manifest: `node <worker> <tools.json>`. */
	readonly worker: string;
	readonly tools: readonly ToolDefinition[];
}

export interface ToolsManifestOptions {
	/**
	 * The module that exports the tools to expose: a list, or a function
	 * (sync or async) returning one, as `default` or `tools`. Its path, or a
	 * `file:` URL.
	 */
	readonly module: string | URL;
	/** Where to write the manifest. Default `tools.json` beside the module. */
	readonly output?: string | URL;
}

/** The worker of this polaris, as built beside this module. */
const WORKER = new URL(
	import.meta.url.endsWith(".ts") ? "./worker-main.ts" : "./worker-main.js",
	import.meta.url,
);

/**
 * Import the tools module, and write the manifest that lists its tools.
 * Returns the manifest, so a caller can report what it wrote.
 */
export async function writeToolsManifest(
	options: ToolsManifestOptions,
): Promise<ToolsManifest> {
	const module = fileURLToPath(moduleUrl(options.module));
	const output =
		options.output === undefined
			? `${dirname(module)}${sep}tools.json`
			: fileURLToPath(moduleUrl(options.output));
	const tools = await loadTools(module);
	const from = dirname(output);
	const path = (to: string): string => {
		const relativePath = relative(from, to).split(sep).join("/");
		return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
	};
	const manifest: ToolsManifest = {
		version: 1,
		protocol: WORKER_PROTOCOL,
		module: path(module),
		worker: path(fileURLToPath(WORKER)),
		tools: new ToolHost(tools).definitions,
	};
	await mkdir(from, { recursive: true });
	await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`);
	return manifest;
}
