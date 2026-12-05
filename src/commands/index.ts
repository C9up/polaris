/**
 * `@c9up/polaris/commands`: the console commands polaris ships, registered
 * once in the application's `reamrc.ts`:
 *
 *   commands: [() => import('@c9up/polaris/commands')]
 *
 *   ream polaris:index                  write polaris.json
 *   ream make:tool canton_rate          app/tools/canton_rate.ts
 *   ream make:skill payroll --module hr where the skill pattern says
 *
 * The shape ream's kernel loads (`getMetaData` / `getCommand`), declared here
 * so polaris does not import `@c9up/ream`. The commands do not boot the
 * application: they read `catalog` from `config/polaris.ts` off disk.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type CatalogConfig,
	DEFAULT_SKILL_PATTERNS,
	DEFAULT_TOOL_PATTERNS,
	writeCatalog,
} from "../catalog/discover.js";
import { isObject } from "../mcp/rpc.js";

interface ArgumentMetaData {
	readonly type: "string";
	readonly propertyName: string;
	readonly argumentName: string;
	readonly description: string;
	readonly required: boolean;
}

interface FlagMetaData {
	readonly type: "string" | "boolean";
	readonly propertyName: string;
	readonly flagName: string;
	readonly description: string;
	readonly alias: string[];
	readonly required: boolean;
}

/** The static side the kernel reads. */
export interface PolarisCommandClass {
	new (): { run(): Promise<void> };
	readonly commandName: string;
	readonly description: string;
	readonly options: { readonly startApp: boolean };
	readonly args: readonly ArgumentMetaData[];
	readonly flags: readonly FlagMetaData[];
}

/** What the kernel reads to list a command without importing it. */
export interface CommandMetaData {
	commandName: string;
	namespace: string | null;
	description: string;
	aliases: string[];
	options: Record<string, unknown>;
	args: readonly unknown[];
	flags: readonly unknown[];
}

const flag = (
	propertyName: string,
	flagName: string,
	type: FlagMetaData["type"],
	description: string,
): FlagMetaData => ({
	type,
	propertyName,
	flagName,
	description,
	alias: [],
	required: false,
});

const nameArgument = (description: string): ArgumentMetaData => ({
	type: "string",
	propertyName: "name",
	argumentName: "name",
	description,
	required: true,
});

const MAKE_FLAGS: readonly FlagMetaData[] = [
	flag(
		"module",
		"module",
		"string",
		"The module to write into: replaces the `*` of the configured pattern",
	),
	flag("dryRun", "dry-run", "boolean", "Show the file, write nothing"),
	flag("force", "force", "boolean", "Overwrite a file that exists"),
];

/** Where the commands print, so a test can listen. */
export interface CommandOutput {
	log(text: string): void;
	error(text: string): void;
}

let output: CommandOutput = console;

/** @internal Send the commands' output elsewhere (tests). */
export function setCommandOutput(value: CommandOutput): void {
	output = value;
}

const fail = (message: string): void => {
	output.error(`[polaris] ${message}`);
	process.exitCode = 1;
};

/**
 * The `catalog` of `config/polaris.ts`, read off disk. A config that cannot
 * be imported gives the defaults, and the reason is printed.
 */
export async function projectCatalogConfig(
	cwd = process.cwd(),
): Promise<CatalogConfig | false> {
	const file = join(cwd, "config", "polaris.ts");
	if (!existsSync(file)) return {};
	try {
		const module: unknown = await import(pathToFileURL(file).href);
		const config = isObject(module) ? module.default : undefined;
		const catalog = isObject(config) ? config.catalog : undefined;
		if (catalog === false) return false;
		return isCatalogConfig(catalog) ? catalog : {};
	} catch (error) {
		output.error(
			`[polaris] config/polaris.ts could not be read, the default folders are used: ${error instanceof Error ? error.message : String(error)}`,
		);
		return {};
	}
}

const isPatterns = (value: unknown): boolean =>
	value === undefined ||
	(Array.isArray(value) && value.every((item) => typeof item === "string"));

function isCatalogConfig(value: unknown): value is CatalogConfig {
	return (
		isObject(value) &&
		isPatterns(value.tools) &&
		isPatterns(value.skills) &&
		(value.manifest === undefined || typeof value.manifest === "string")
	);
}

/** `CantonRate`, `canton-rate`, `canton rate` -> `canton_rate`. */
export function snakeCase(name: string): string {
	return name
		.trim()
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/[\s-]+/g, "_")
		.toLowerCase();
}

/**
 * The path a generator writes to, from the first pattern that fits:
 * with `module`, the first with a `*` in a folder, which `module` replaces;
 * without, the first with none. A `*` left in the last segment of a file
 * pattern takes `file`; a folder pattern gets `file` appended.
 */
export function destination(
	patterns: readonly string[],
	module: string | undefined,
	file: string,
): string | { problem: string } {
	const folderStar = (pattern: string) =>
		pattern
			.split("/")
			.slice(0, -1)
			.some((part) => part.includes("*")) ||
		(!isFilePattern(pattern) && pattern.includes("*"));
	const pattern =
		module === undefined
			? patterns.find((item) => !folderStar(item))
			: patterns.find(folderStar);
	if (pattern === undefined) {
		return {
			problem:
				module === undefined
					? `every pattern (${patterns.join(", ")}) names a module: give --module`
					: `no pattern (${patterns.join(", ")}) has a '*' for a module`,
		};
	}
	let path = module === undefined ? pattern : pattern.replace("*", module);
	if (isFilePattern(path)) {
		const at = path.lastIndexOf("/") + 1;
		const extension = path.slice(path.search(/\.[mc]?[jt]s$/));
		const last = path.slice(at, path.length - extension.length);
		path = `${path.slice(0, at)}${last.includes("*") ? last.replace("*", file) : file}${extension}`;
	} else {
		path = `${path.replace(/\/+$/, "")}/${file}.ts`;
	}
	if (/[*?[\]{}]/.test(path)) {
		return {
			problem: `the pattern '${pattern}' does not say where to write: use a plainer one first`,
		};
	}
	return path;
}

function isFilePattern(pattern: string): boolean {
	return /\.[mc]?[jt]s$/.test(pattern);
}

const MODULE_NAME = /^[a-z0-9][a-z0-9_-]*$/i;

/** Write `content` to `path` (relative to the cwd), honouring the flags. */
async function generate(
	path: string,
	content: string,
	options: { dryRun: boolean; force: boolean },
): Promise<void> {
	const absolute = resolve(path);
	const exists = existsSync(absolute);
	if (options.dryRun) {
		output.log(`${path}${exists ? " (exists)" : ""} - dry run`);
		output.log(content);
		return;
	}
	if (exists && !options.force) {
		output.log(`skip ${path}: the file exists, use --force`);
		return;
	}
	await mkdir(dirname(absolute), { recursive: true });
	await writeFile(absolute, content);
	output.log(`create ${path}`);
	output.log("Run `ream polaris:index` to add it to polaris.json.");
}

export const TOOL_STUB = (
	name: string,
): string => `import { defineTool } from '@c9up/polaris'

export default defineTool({
  name: '${name}',
  description: 'TODO: what the tool does, and when the model should call it.',
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  run: async () => {
    return 'TODO'
  },
})
`;

export const SKILL_STUB = (name: string): string => `---
name: ${name}
description: TODO: what the skill is for, and when the model should load it.
---
# ${name}

TODO: the instructions the model follows once it loads this skill. Files
beside this one can be read with read_skill_file; tools go in tools/.
`;

class IndexCommand {
	static readonly commandName = "polaris:index";
	static readonly description =
		"List the application's tools and skills in polaris.json";
	static readonly options = { startApp: false };
	static readonly args: readonly ArgumentMetaData[] = [];
	static readonly flags: readonly FlagMetaData[] = [];

	async run(): Promise<void> {
		const config = await projectCatalogConfig();
		if (config === false) {
			fail("`catalog` is false in config/polaris.ts: nothing to index");
			return;
		}
		try {
			const { manifest, path } = await writeCatalog(config);
			output.log(
				`Wrote ${relative(process.cwd(), path)}: ${manifest.tools.length} tool(s), ${manifest.skills.length} skill(s).`,
			);
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error));
		}
	}
}

class MakeToolCommand {
	static readonly commandName = "make:tool";
	static readonly description = "Generate a polaris tool";
	static readonly options = { startApp: false };
	static readonly args = [
		nameArgument("The tool's name, as the model sees it"),
	];
	static readonly flags = MAKE_FLAGS;

	declare name: string;
	declare module: string | undefined;
	declare dryRun: boolean | undefined;
	declare force: boolean | undefined;

	async run(): Promise<void> {
		const name = snakeCase(this.name);
		if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
			fail(
				`'${this.name}' is not a tool name: letters, digits and underscores, 64 at most, starting with a letter`,
			);
			return;
		}
		await make(this, name, name, "tools", TOOL_STUB(name));
	}
}

class MakeSkillCommand {
	static readonly commandName = "make:skill";
	static readonly description = "Generate a polaris skill: a SKILL.md folder";
	static readonly options = { startApp: false };
	static readonly args = [nameArgument("The skill's name")];
	static readonly flags = MAKE_FLAGS;

	declare name: string;
	declare module: string | undefined;
	declare dryRun: boolean | undefined;
	declare force: boolean | undefined;

	async run(): Promise<void> {
		const name = snakeCase(this.name).replace(/_/g, "-");
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
			fail(
				`'${this.name}' is not a skill name: lower-case letters, digits and single hyphens, 64 at most`,
			);
			return;
		}
		await make(this, name, `${name}/SKILL`, "skills", SKILL_STUB(name));
	}
}

async function make(
	command: {
		module: string | undefined;
		dryRun: boolean | undefined;
		force: boolean | undefined;
	},
	name: string,
	file: string,
	kind: "tools" | "skills",
	content: string,
): Promise<void> {
	if (command.module !== undefined && !MODULE_NAME.test(command.module)) {
		fail(`'${command.module}' is not a module name`);
		return;
	}
	const config = await projectCatalogConfig();
	const patterns =
		config === false
			? []
			: (config[kind] ??
				(kind === "tools" ? DEFAULT_TOOL_PATTERNS : DEFAULT_SKILL_PATTERNS));
	if (patterns.length === 0) {
		fail(`config/polaris.ts lists no ${kind} folder`);
		return;
	}
	// A skill is a folder: its SKILL.md never fits a file pattern.
	const usable =
		kind === "skills"
			? patterns.filter((pattern) => !isFilePattern(pattern))
			: patterns;
	const found = destination(usable, command.module, file);
	if (typeof found !== "string") {
		fail(`cannot place '${name}': ${found.problem}`);
		return;
	}
	const path = kind === "skills" ? found.replace(/\.ts$/, ".md") : found;
	await generate(path, content, {
		dryRun: command.dryRun === true,
		force: command.force === true,
	});
}

const COMMANDS: readonly PolarisCommandClass[] = [
	IndexCommand,
	MakeToolCommand,
	MakeSkillCommand,
];

function serialize(command: PolarisCommandClass): CommandMetaData {
	const colon = command.commandName.indexOf(":");
	return {
		commandName: command.commandName,
		namespace: colon === -1 ? null : command.commandName.slice(0, colon),
		description: command.description,
		aliases: [],
		options: { ...command.options },
		args: command.args,
		flags: command.flags,
	};
}

export async function getMetaData(): Promise<CommandMetaData[]> {
	return COMMANDS.map(serialize);
}

export async function getCommand(
	metadata: CommandMetaData,
): Promise<PolarisCommandClass | null> {
	return (
		COMMANDS.find((command) => command.commandName === metadata.commandName) ??
		null
	);
}
