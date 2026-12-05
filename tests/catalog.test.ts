/**
 * The catalog: the application's tools and skills found by glob patterns,
 * listed at build in polaris.json, given to a run by name; and the commands
 * that index it and generate a tool or a skill.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	Catalog,
	type CatalogManifest,
	indexCatalog,
	writeCatalog,
} from "../src/catalog/index.js";
import {
	type CommandMetaData,
	destination,
	getCommand,
	getMetaData,
	projectCatalogConfig,
	setCommandOutput,
	snakeCase,
} from "../src/commands/index.js";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import PolarisProvider, {
	type PolarisAppContext,
} from "../src/PolarisProvider.js";
import catalogService, { getCatalog } from "../src/services/catalog.js";
import { clearPolaris } from "../src/services/main.js";
import { ask, asRequested, makeDriver, rejection } from "./helpers.js";

const temporary: string[] = [];
const startDir = process.cwd();
afterEach(async () => {
	process.chdir(startDir);
	process.exitCode = undefined;
	await Promise.all(
		temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

/** A temporary application holding `files` (path to text). */
async function project(files: Record<string, string>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "polaris-catalog-"));
	temporary.push(dir);
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(dir, path, ".."), { recursive: true });
		await writeFile(join(dir, path), text);
	}
	return dir;
}

/** A tool module that needs no import: plain objects of a tool's shape. */
const toolModule = (...names: string[]) => {
	const tools = names.map(
		(name) =>
			`{ name: ${JSON.stringify(name)}, definition: { name: ${JSON.stringify(name)}, description: "The ${name} tool", inputSchema: { type: "object" } }, execute: async () => ({ ok: true, content: "${name} ran" }) }`,
	);
	return `export default [${tools.join(", ")}];\n`;
};

const skillMd = (name: string) =>
	`---\nname: ${name}\ndescription: The ${name} skill.\n---\nDo ${name}.\n`;

const modular = {
	"app/modules/conversation/tools/search.mjs": toolModule("search_messages"),
	"app/modules/conversation/tools/_shared.mjs":
		"throw new Error('imported');\n",
	"app/modules/checklists/http/checklist_tool.mjs": toolModule(
		"open_checklist",
		"close_checklist",
	),
	"app/modules/checklists/http/checklists_controller.mjs":
		"throw new Error('imported');\n",
	"app/modules/checklists/http/notes.md": "x",
	"app/modules/conversation/infrastructure/message_index_tool.mjs":
		toolModule("index_messages"),
	"app/modules/conversation/infrastructure/message_repository.mjs":
		"throw new Error('imported');\n",
	"app/modules/billing/skills/invoicing/SKILL.md": skillMd("invoicing"),
	"app/modules/billing/skills/notes/readme.md": "x",
	"app/modules/hr/skills/payroll/SKILL.md": skillMd("payroll"),
};

const modularConfig = {
	tools: [
		"app/modules/*/tools",
		"app/modules/*/http/*_tool.mjs",
		"app/modules/*/infrastructure/*_tool.mjs",
	],
	skills: ["app/modules/*/skills"],
};

describe("indexCatalog", () => {
	it("finds the tools and skills of every module the patterns match", async () => {
		const root = await project(modular);
		const manifest = await indexCatalog({ root, ...modularConfig });
		expect(manifest).toEqual({
			version: 1,
			tools: [
				{
					name: "search_messages",
					description: "The search_messages tool",
					module: "app/modules/conversation/tools/search.mjs",
				},
				{
					name: "open_checklist",
					description: "The open_checklist tool",
					module: "app/modules/checklists/http/checklist_tool.mjs",
				},
				{
					name: "close_checklist",
					description: "The close_checklist tool",
					module: "app/modules/checklists/http/checklist_tool.mjs",
				},
				{
					name: "index_messages",
					description: "The index_messages tool",
					module:
						"app/modules/conversation/infrastructure/message_index_tool.mjs",
				},
			],
			skills: [
				{
					name: "invoicing",
					description: "The invoicing skill.",
					folder: "app/modules/billing/skills/invoicing",
				},
				{
					name: "payroll",
					description: "The payroll skill.",
					folder: "app/modules/hr/skills/payroll",
				},
			],
		});
	});

	it("reads app/tools and resources/skills by default, and a pattern may name a skill folder", async () => {
		const root = await project({
			"app/tools/a.mjs": toolModule("a"),
			"resources/skills/vat/SKILL.md": skillMd("vat"),
			"extra/payroll/SKILL.md": skillMd("payroll"),
		});
		const found = await indexCatalog({ root });
		expect(found.tools.map((tool) => tool.name)).toEqual(["a"]);
		expect(found.skills.map((skill) => skill.name)).toEqual(["vat"]);
		const named = await indexCatalog({
			root,
			tools: ["app/tools/*.mjs", "app/tools"],
			skills: ["extra/payroll", "resources/skills/vat/SKILL.md"],
		});
		// One file matched twice is one module.
		expect(named.tools).toHaveLength(1);
		expect(named.skills.map((skill) => skill.name)).toEqual(["payroll"]);
		expect(await indexCatalog({ root: join(root, "app") })).toEqual({
			version: 1,
			tools: [],
			skills: [],
		});
	});

	it("refuses one tool name in two modules, naming both files", async () => {
		const root = await project({
			"app/modules/a/tools/x.mjs": toolModule("lookup"),
			"app/modules/b/tools/y.mjs": toolModule("lookup"),
		});
		const error = await rejection(
			indexCatalog({ root, tools: ["app/modules/*/tools"] }),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_CATALOG);
		expect(String(error)).toContain(
			"two tools are named 'lookup': in 'app/modules/a/tools/x.mjs' and in 'app/modules/b/tools/y.mjs'",
		);
	});

	it("refuses one skill name in two modules, naming both folders", async () => {
		const root = await project({
			"app/modules/a/skills/one/SKILL.md": skillMd("same"),
			"app/modules/b/skills/two/SKILL.md": skillMd("same"),
		});
		expect(
			String(
				await rejection(
					indexCatalog({ root, tools: [], skills: ["app/modules/*/skills"] }),
				),
			),
		).toContain(
			"two skills are named 'same': in 'app/modules/a/skills/one' and in 'app/modules/b/skills/two'",
		);
	});

	it.each([
		[{ tools: ["/etc"] }, /the pattern '\/etc' must be a path within/],
		[{ tools: ["../x"] }, /the pattern '..\/x' must be a path within/],
		[{ skills: [" "] }, /must be a path within/],
	])("refuses the pattern %o", async (config, message) => {
		const root = await project({});
		expect(String(await rejection(indexCatalog({ root, ...config })))).toMatch(
			message,
		);
	});

	it("refuses a module without tools, and reports a skill it cannot read", async () => {
		const root = await project({
			"app/tools/x.mjs": "export const y = 1;\n",
			"resources/skills/bad/SKILL.md": "no frontmatter",
		});
		expect(String(await rejection(indexCatalog({ root })))).toContain(
			"'app/tools/x.mjs' must export a tool",
		);
		const skill = await rejection(indexCatalog({ root, tools: [] }));
		expect(skill).toBeInstanceOf(errors.E_POLARIS_INVALID_SKILL);
	});
});

describe("Catalog", () => {
	it("gives a run the tools it names, importing only their modules", async () => {
		const root = await project({
			"app/tools/a.mjs": toolModule("alpha", "beta"),
			"app/tools/broken.mjs": "throw new Error('imported');\n",
		});
		const manifest: CatalogManifest = {
			version: 1,
			tools: [
				{ name: "alpha", description: "A", module: "app/tools/a.mjs" },
				{ name: "beta", description: "B", module: "app/tools/a.mjs" },
				{ name: "gamma", description: "C", module: "app/tools/broken.mjs" },
			],
			skills: [],
		};
		await writeFile(join(root, "polaris.json"), JSON.stringify(manifest));
		const catalog = await Catalog.read(join(root, "polaris.json"));
		expect(catalog.toolList.map((tool) => tool.name)).toEqual([
			"alpha",
			"beta",
			"gamma",
		]);
		const tools = await catalog.tools(["beta", "alpha"]);
		expect(tools.map((tool) => tool.name)).toEqual(["beta", "alpha"]);
		// The module of gamma was never imported: it would have thrown.
		expect(String(await rejection(catalog.tools(["gamma"])))).toContain(
			"'app/tools/broken.mjs' failed to load: imported",
		);

		const polaris = new Polaris({
			default: "main",
			providers: { main: () => makeDriver() },
		});
		const fake = polaris.fake();
		fake.callTool("alpha", {}).reply("Done.");
		await polaris.run({ ...ask(), tools });
		const last = fake.requests[1]?.messages.at(-1);
		expect(JSON.stringify(last)).toContain("alpha ran");
	});

	it("says what to run when a name is unknown or a module changed", async () => {
		const root = await project({ "app/tools/a.mjs": toolModule("alpha") });
		const { path } = await writeCatalog({ root });
		expect(path).toBe(join(root, "polaris.json"));
		const catalog = await Catalog.read(path);
		expect(String(await rejection(catalog.tools(["nope"])))).toContain(
			`no tool is named 'nope': '${path}' lists none; run \`ream polaris:index\` after adding one`,
		);
		expect(String(await rejection(catalog.skills(["nope"])))).toContain(
			"no skill is named 'nope'",
		);
		expect((await catalog.tools()).map((tool) => tool.name)).toEqual(["alpha"]);

		await writeFile(join(root, "app/tools/a.mjs"), toolModule("renamed"));
		const stale = new Catalog(
			{
				version: 1,
				tools: [{ name: "alpha", description: "", module: "app/tools/b.mjs" }],
				skills: [],
			},
			root,
		);
		await writeFile(join(root, "app/tools/b.mjs"), toolModule("other"));
		expect(String(await rejection(stale.tools(["alpha"])))).toContain(
			"'app/tools/b.mjs' no longer exports the tool 'alpha'; run `ream polaris:index`",
		);
	});

	it("reads an absent manifest as an empty catalog, and refuses one that is not a manifest", async () => {
		const root = await project({ "polaris.json": '{"version": 2}' });
		const empty = await Catalog.read(join(root, "missing.json"));
		expect(empty.toolList).toEqual([]);
		expect(String(await rejection(empty.tools(["a"])))).toContain(
			"no tool is named 'a': no manifest was found; run `ream polaris:index`",
		);
		const error = await rejection(Catalog.read(join(root, "polaris.json")));
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_CATALOG);
		await writeFile(join(root, "polaris.json"), "not json");
		expect(
			String(await rejection(Catalog.read(join(root, "polaris.json")))),
		).toMatch(/is not a polaris manifest/);
	});

	it("imports the compiled module of a built application", async () => {
		const root = await project({ "app/tools/a.js": toolModule("alpha") });
		const catalog = new Catalog(
			{
				version: 1,
				tools: [{ name: "alpha", description: "", module: "app/tools/a.ts" }],
				skills: [],
			},
			root,
		);
		expect((await catalog.tools(["alpha"])).map((tool) => tool.name)).toEqual([
			"alpha",
		]);
	});

	it("reads the skills it names from their folders", async () => {
		const root = await project(modular);
		const { path } = await writeCatalog({
			root,
			...modularConfig,
			manifest: "build/polaris.json",
		});
		const written: unknown = JSON.parse(await readFile(path, "utf8"));
		expect(JSON.stringify(written)).toContain(
			'"folder":"../app/modules/hr/skills/payroll"',
		);
		const catalog = await Catalog.read(path);
		expect(catalog.skillList.map((skill) => skill.name)).toEqual([
			"invoicing",
			"payroll",
		]);
		const [payroll] = await catalog.skills(["payroll"]);
		expect(payroll?.instructions).toBe("Do payroll.");
		expect(await catalog.skills()).toHaveLength(2);
	});
});

describe("PolarisProvider and the catalog", () => {
	function app(config: Record<string, unknown>, appRoot?: URL) {
		const factories = new Map<string | symbol, () => unknown>();
		const context: PolarisAppContext = {
			container: {
				singleton(token, factory) {
					factories.set(token, factory);
				},
				has: (token) => factories.has(token),
				async resolve<T>(token: string | symbol): Promise<T> {
					const factory = factories.get(token);
					if (!factory) throw new Error(`nothing bound to ${String(token)}`);
					return asRequested<T>(await factory());
				},
			},
			config: {
				get: <T>(key: string) => asRequested<T | undefined>(config[key]),
			},
			appRoot,
		};
		return { context, factories };
	}
	const providers = { main: () => makeDriver() };

	afterEach(() => clearPolaris());

	it("reads polaris.json from the application's root and publishes the catalog", async () => {
		const root = await project({ "app/tools/a.mjs": toolModule("alpha") });
		await writeCatalog({ root, manifest: "config/tools.json" });
		const { context } = app(
			{ polaris: { providers, catalog: { manifest: "config/tools.json" } } },
			pathToFileURL(`${root}/`),
		);
		const provider = new PolarisProvider(context);
		provider.register();
		await provider.boot();
		const bound = await context.container.resolve<Catalog>("polaris.catalog");
		expect(getCatalog()).toBe(bound);
		expect(catalogService.toolList.map((tool) => tool.name)).toEqual(["alpha"]);
		expect(
			(await catalogService.tools(["alpha"])).map((tool) => tool.name),
		).toEqual(["alpha"]);
		await provider.shutdown();
		expect(getCatalog()).toBeUndefined();
		expect(() => catalogService.toolList).toThrow(errors.E_POLARIS_NOT_BOOTED);
		expect(Reflect.get(catalogService, "then")).toBeUndefined();
	});

	it("reads none with catalog: false, and an empty one when nothing was indexed", async () => {
		const off = app({ polaris: { providers, catalog: false } });
		const provider = new PolarisProvider(off.context);
		provider.register();
		await provider.boot();
		expect(off.factories.has("polaris.catalog")).toBe(false);
		expect(getCatalog()).toBeUndefined();

		const root = await project({});
		process.chdir(root);
		const none = app({ polaris: { providers } });
		const other = new PolarisProvider(none.context);
		other.register();
		await other.boot();
		expect(getCatalog()?.toolList).toEqual([]);
		// A provider that no longer owns the published catalog leaves it.
		await provider.shutdown();
		expect(getCatalog()).toBeDefined();
		await other.shutdown();
	});
});

describe("the commands", () => {
	const lines: string[] = [];
	beforeEach(() => {
		lines.length = 0;
		setCommandOutput({
			log: (text) => lines.push(text),
			error: (text) => lines.push(`error: ${text}`),
		});
	});
	afterEach(() => setCommandOutput(console));

	async function command(name: string, input: Record<string, unknown> = {}) {
		const metadata = (await getMetaData()).find(
			(entry) => entry.commandName === name,
		);
		if (metadata === undefined) throw new Error(`no command ${name}`);
		const Command = await getCommand(metadata);
		if (Command === null) throw new Error(`no class for ${name}`);
		const instance = new Command();
		Object.assign(instance, input);
		await instance.run();
	}

	it("are listed for ream's kernel, with their arguments and flags", async () => {
		const metadata = await getMetaData();
		expect(metadata.map((entry) => entry.commandName)).toEqual([
			"polaris:index",
			"make:tool",
			"make:skill",
		]);
		const tool = metadata[1];
		if (tool === undefined) throw new Error("make:tool is not listed");
		expect(tool.namespace).toBe("make");
		expect(tool.options).toEqual({ startApp: false });
		expect(JSON.stringify(tool.flags)).toContain('"flagName":"dry-run"');
		const unknown: CommandMetaData = { ...tool, commandName: "x" };
		expect(await getCommand(unknown)).toBeNull();
	});

	it("polaris:index writes the manifest the config describes", async () => {
		const root = await project({
			...modular,
			"config/polaris.ts": `export default { providers: {}, catalog: ${JSON.stringify({ ...modularConfig, manifest: "build/polaris.json" })} }\n`,
		});
		process.chdir(root);
		await command("polaris:index");
		expect(lines).toEqual(["Wrote build/polaris.json: 4 tool(s), 2 skill(s)."]);
		expect(existsSync(join(root, "build/polaris.json"))).toBe(true);
	});

	it("polaris:index reports a failure, a disabled catalog and an unreadable config", async () => {
		const root = await project({
			"app/modules/a/tools/x.mjs": toolModule("lookup"),
			"app/modules/b/tools/y.mjs": toolModule("lookup"),
			"config/polaris.ts": `export default { catalog: { tools: ["app/modules/*/tools"] } }\n`,
		});
		process.chdir(root);
		await command("polaris:index");
		expect(lines[0]).toContain("error: [polaris]");
		expect(lines[0]).toContain("two tools are named 'lookup'");
		expect(process.exitCode).toBe(1);

		// A command runs in its own process: each config below is a new file,
		// not one the module cache already holds.
		const off = await project({
			"config/polaris.ts": "export default { catalog: false }\n",
		});
		expect(await projectCatalogConfig(off)).toBe(false);
		process.chdir(off);
		await command("polaris:index");
		expect(lines.at(-1)).toContain("nothing to index");
		const broken = await project({
			"config/polaris.ts": "throw new Error('no env')\n",
		});
		expect(await projectCatalogConfig(broken)).toEqual({});
		expect(lines.at(-1)).toContain("config/polaris.ts could not be read");
	});

	it("make:tool writes where the pattern says, in the module asked for", async () => {
		const root = await project({
			"config/polaris.ts": `export default { catalog: { tools: ["app/tools", "app/modules/*/http/*_tool.ts"] } }\n`,
		});
		process.chdir(root);
		await command("make:tool", { name: "CantonRate", module: "conversation" });
		const path = "app/modules/conversation/http/canton_rate_tool.ts";
		expect(lines[0]).toBe(`create ${path}`);
		const written = await readFile(join(root, path), "utf8");
		expect(written).toContain("name: 'canton_rate'");
		expect(written).toContain("import { defineTool } from '@c9up/polaris'");

		await command("make:tool", { name: "canton-rate" });
		expect(existsSync(join(root, "app/tools/canton_rate.ts"))).toBe(true);

		lines.length = 0;
		await command("make:tool", { name: "canton_rate" });
		expect(lines).toEqual([
			"skip app/tools/canton_rate.ts: the file exists, use --force",
		]);
		await writeFile(join(root, "app/tools/canton_rate.ts"), "old");
		await command("make:tool", { name: "canton_rate", force: true });
		expect(
			await readFile(join(root, "app/tools/canton_rate.ts"), "utf8"),
		).toContain("defineTool");
	});

	it("make:tool --dry-run shows the file and writes nothing", async () => {
		const root = await project({});
		process.chdir(root);
		await command("make:tool", { name: "lookup", dryRun: true });
		expect(lines[0]).toBe("app/tools/lookup.ts - dry run");
		expect(lines[1]).toContain("name: 'lookup'");
		expect(existsSync(join(root, "app/tools"))).toBe(false);
	});

	it("make:skill writes a SKILL.md folder, in the module asked for", async () => {
		const root = await project({
			"config/polaris.ts": `export default { catalog: { skills: ["app/modules/*/skills"] } }\n`,
		});
		process.chdir(root);
		await command("make:skill", { name: "SwissPayroll", module: "hr" });
		const path = "app/modules/hr/skills/swiss-payroll/SKILL.md";
		expect(lines[0]).toBe(`create ${path}`);
		expect(await readFile(join(root, path), "utf8")).toContain(
			"name: swiss-payroll\ndescription: TODO",
		);
		// The generated skill is a valid one.
		const { manifest } = await writeCatalog({
			root,
			tools: [],
			skills: ["app/modules/*/skills"],
		});
		expect(manifest.skills.map((skill) => skill.name)).toEqual([
			"swiss-payroll",
		]);
	});

	it.each([
		["make:tool", { name: "9lives" }, /'9lives' is not a tool name/],
		["make:skill", { name: "a".repeat(65) }, /is not a skill name/],
		[
			"make:tool",
			{ name: "ok", module: "../x" },
			/'..\/x' is not a module name/,
		],
		[
			"make:tool",
			{ name: "ok", module: "chat" },
			/no pattern \(app\/tools\) has a '\*' for a module/,
		],
	])("%s refuses %o", async (name, input, message) => {
		const root = await project({});
		process.chdir(root);
		await command(name, input);
		expect(lines.join("\n")).toMatch(message);
		expect(process.exitCode).toBe(1);
	});

	it("refuses to place a file when the config gives no folder", async () => {
		const root = await project({
			"config/polaris.ts": "export default { catalog: { skills: [] } }\n",
		});
		process.chdir(root);
		await command("make:skill", { name: "vat" });
		expect(lines.join("\n")).toContain(
			"config/polaris.ts lists no skills folder",
		);
		process.chdir(
			await project({
				"config/polaris.ts": "export default { catalog: false }\n",
			}),
		);
		await command("make:tool", { name: "vat" });
		expect(lines.join("\n")).toContain("lists no tools folder");
	});
});

describe("destination", () => {
	it.each([
		[["app/tools"], undefined, "app/tools/x.ts"],
		[["app/tools/"], undefined, "app/tools/x.ts"],
		[["app/tools/*.ts"], undefined, "app/tools/x.ts"],
		[["app/tools/*_tool.mts"], undefined, "app/tools/x_tool.mts"],
		[["app/tools/tool.ts"], undefined, "app/tools/x.ts"],
		[["app/modules/*/tools", "app/tools"], undefined, "app/tools/x.ts"],
		[
			["app/tools", "app/modules/*/tools"],
			"chat",
			"app/modules/chat/tools/x.ts",
		],
		[["app/*"], "chat", "app/chat/x.ts"],
	])("places %o (module %s) at %s", (patterns, module, path) => {
		expect(destination(patterns, module, "x")).toBe(path);
	});

	it.each([
		[["app/modules/*/tools"], undefined, /names a module: give --module/],
		[["app/**/tools"], "chat", /does not say where to write/],
	])("refuses %o (module %s)", (patterns, module, message) => {
		const found = destination(patterns, module, "x");
		expect(typeof found === "string" ? found : found.problem).toMatch(message);
	});

	it("turns a name into snake case", () => {
		expect(snakeCase(" Canton Rate ")).toBe("canton_rate");
		expect(snakeCase("cantonRate")).toBe("canton_rate");
	});
});
