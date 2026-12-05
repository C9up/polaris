/**
 * Skills: declared in code or read from a folder, given to a run by their
 * name and description, loaded by the model with their tools.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { Polaris } from "../src/Polaris.js";
import { parseSkillDocument } from "../src/skills/frontmatter.js";
import {
	defineSkill,
	isSkill,
	MAX_SKILL_BYTES,
	MAX_SKILLS,
	type PolarisSkill,
	readSkill,
	readSkills,
	type SkillSpec,
	useSkills,
} from "../src/skills/index.js";
import { defineTool, type PolarisTool } from "../src/tools.js";
import type { ChatRequest, ToolResultPart } from "../src/types.js";
import { ask, asRequested, makeDriver, rejection } from "./helpers.js";

const fixtures = fileURLToPath(new URL("./fixtures/skills/", import.meta.url));
const payrollDir = join(fixtures, "payroll");

const temporary: string[] = [];
afterEach(async () => {
	await Promise.all(
		temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

/** A temporary folder holding `files` (path to content). */
async function folder(
	files: Record<string, string | Uint8Array>,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "polaris-skill-"));
	temporary.push(dir);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(dir, path, ".."), { recursive: true });
		await writeFile(join(dir, path), content);
	}
	return dir;
}

const skillMd = (
	name: string,
	description = "Does a thing.",
	body = "Do it.",
) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

/** A tool module that needs no import: a plain object of a tool's shape. */
const plainTool = (name: string) =>
	`export default { name: ${JSON.stringify(name)}, definition: { name: ${JSON.stringify(name)}, description: "x", inputSchema: { type: "object" } }, execute: async () => ({ ok: true, content: "ran" }) };\n`;

const tool = (name: string, content = `${name} ran`): PolarisTool =>
	defineTool({
		name,
		description: `The ${name} tool`,
		inputSchema: { type: "object" },
		run: () => content,
	});

function app() {
	const polaris = new Polaris({
		default: "main",
		providers: { main: () => makeDriver() },
	});
	return { polaris, fake: polaris.fake() };
}

const toolNames = (request: ChatRequest | undefined): string[] =>
	(request?.tools ?? []).map((definition) => definition.name);

function answered(requests: readonly ChatRequest[], index: number): string[] {
	const last = requests[index]?.messages.at(-1);
	if (last?.role !== "user" || typeof last.content === "string") return [];
	return last.content
		.filter((part): part is ToolResultPart => part.type === "tool_result")
		.map((part) => part.content);
}

describe("the SKILL.md frontmatter", () => {
	it("reads plain, quoted and block strings, and skips maps and lists", () => {
		const parsed = parseSkillDocument(
			[
				"﻿---",
				"name: payroll # the name",
				'quoted: "a \\"b\\" c"',
				"single: 'it''s'",
				"literal: |",
				"  one",
				"    two",
				"",
				"folded: >-",
				"  one",
				"  two",
				"",
				"  three",
				"plain: first",
				"  second",
				"metadata:",
				"  author: me",
				"list:",
				"  - a",
				"flow: [a, b]",
				"map: {a: 1}",
				'broken: "no end',
				"open: 'no end",
				"number: 3",
				"empty:",
				"not a key",
				"---",
				"",
				"The body.",
			].join("\r\n"),
		);
		expect(parsed).toEqual({
			data: {
				name: "payroll",
				quoted: 'a "b" c',
				single: "it's",
				literal: "one\n  two",
				folded: "one two\nthree",
				plain: "first second",
				number: "3",
			},
			body: "The body.",
		});
	});

	it("finds none without the opening and closing lines", () => {
		expect(parseSkillDocument("name: x\n")).toBeUndefined();
		expect(parseSkillDocument("---\nname: x\n")).toBeUndefined();
		expect(parseSkillDocument("---\n---\n")).toEqual({ data: {}, body: "" });
	});

	it("reads an empty block string as empty", () => {
		expect(parseSkillDocument("---\nnote: |\n---\n")?.data).toEqual({
			note: "",
		});
	});
});

describe("defineSkill", () => {
	it("builds a skill whose files are given in code", async () => {
		const skill = defineSkill({
			name: "swiss-payroll",
			description: "  Compute a payslip.  ",
			instructions: "  Ask for the canton.  ",
			tools: [tool("social_rate")],
			files: { "reference/b.md": "B", "a.md": "A" },
		});
		expect(isSkill(skill)).toBe(true);
		expect(skill.description).toBe("Compute a payslip.");
		expect(skill.instructions).toBe("Ask for the canton.");
		expect(await skill.files.list()).toEqual(["a.md", "reference/b.md"]);
		expect(await skill.files.read("reference/b.md")).toBe("B");
		expect(String(await rejection(skill.files.read("c.md")))).toMatch(
			/The skill 'swiss-payroll' has no file 'c.md'./,
		);
		const bare = defineSkill({
			name: "bare",
			description: "d",
			instructions: "i",
		});
		expect(bare.tools).toEqual([]);
		expect(await bare.files.list()).toEqual([]);
	});

	it.each([
		[{ name: "Payroll" }, /a skill name is 1 to 64 lower-case letters/],
		[{ name: "pay--roll" }, /a skill name/],
		[{ name: "a".repeat(65) }, /a skill name/],
		[{ name: 3 }, /a skill name/],
		[{ description: " " }, /has no description/],
		[{ description: "d".repeat(1025) }, /longer than 1024 characters/],
		[{ instructions: "" }, /has no instructions/],
		[
			{ instructions: "i".repeat(MAX_SKILL_BYTES + 1) },
			/instructions .* are larger than/,
		],
		[{ tools: [{ name: "fake" }] }, /must be built by defineTool/],
		[{ tools: [tool("a"), tool("a")] }, /has two tools named 'a'/],
		[{ files: { "a.md": 3 } }, /the file 'a.md' .* is not text/],
		[
			{ files: { "a.md": "x".repeat(MAX_SKILL_BYTES + 1) } },
			/the file 'a.md' .* is larger than/,
		],
	])("refuses %o", (change, message) => {
		const spec = asRequested<SkillSpec>({
			name: "payroll",
			description: "d",
			instructions: "i",
			...change,
		});
		expect(() => defineSkill(spec)).toThrow(errors.E_POLARIS_INVALID_REQUEST);
		expect(() => defineSkill(spec)).toThrow(message);
	});

	it("tells a skill from something else", () => {
		expect(isSkill(null)).toBe(false);
		expect(
			isSkill({ name: "a", description: "b", instructions: "c", tools: [] }),
		).toBe(false);
	});
});

describe("readSkill", () => {
	it("reads the SKILL.md, the files and the tool modules of a folder", async () => {
		const skill = await readSkill(payrollDir);
		expect(skill.name).toBe("payroll");
		expect(skill.description).toBe(
			"Compute a Swiss payslip. Use it for any salary question.",
		);
		expect(skill.instructions).toBe(
			"# Payroll\n\n1. Ask for the canton.\n2. Read reference/avs.md, then call social_rate.",
		);
		// _shared.ts and README.md are not tool modules.
		expect(skill.tools.map((item) => item.name)).toEqual([
			"social_rate",
			"withholding_tax",
		]);
		expect(await skill.files.list()).toEqual([
			"reference/avs.md",
			"scripts/compute.sh",
			"tools/_shared.ts",
			"tools/rates.ts",
			"tools/README.md",
			"tools/withholding.ts",
		]);
		expect(await skill.files.read("reference/avs.md")).toContain("5.3%");
		expect(await skill.files.read("scripts/compute.sh")).toContain("touch");
	});

	it("imports no tool module with importTools: false, and adds the application's tools", async () => {
		const skill = await readSkill(payrollDir, {
			importTools: false,
			tools: [tool("github_search")],
		});
		expect(skill.tools.map((item) => item.name)).toEqual(["github_search"]);
	});

	it("keeps the model's reads within the skill", async () => {
		const outside = await folder({ "secret.txt": "the key" });
		const dir = await folder({
			"SKILL.md": skillMd("files"),
			"big.md": "x".repeat(MAX_SKILL_BYTES + 1),
			"image.png": new Uint8Array([0xff, 0xd8, 0xff]),
			"sub/ok.md": "ok",
			".hidden": "h",
		});
		await symlink(join(outside, "secret.txt"), join(dir, "link.txt"));
		const skill = await readSkill(dir);
		expect(await skill.files.list()).toEqual([
			"big.md",
			"image.png",
			"sub/ok.md",
		]);
		const refused = async (path: string) =>
			String(await rejection(skill.files.read(path)));
		expect(await refused("../secret.txt")).toMatch(
			/is not a path within the skill 'files'/,
		);
		expect(await refused(join(outside, "secret.txt"))).toMatch(
			/is not a path within/,
		);
		expect(await refused("sub\\ok.md")).toMatch(/is not a path within/);
		expect(await refused("sub//ok.md")).toMatch(/is not a path within/);
		expect(await refused("")).toMatch(/is not a path within/);
		expect(await refused("a\0b")).toMatch(/is not a path within/);
		expect(await refused("link.txt")).toMatch(
			/'link.txt' leads out of the skill 'files'/,
		);
		expect(await refused("missing.md")).toMatch(
			/The skill 'files' has no file 'missing.md'/,
		);
		expect(await refused("sub")).toMatch(
			/'sub' is not a file \(skill 'files', file 'sub'\)/,
		);
		expect(await refused("big.md")).toMatch(/is larger than 262144 bytes/);
		expect(await refused("image.png")).toMatch(/'image.png' is not text/);
		expect(await skill.files.read("sub/ok.md")).toBe("ok");
	});

	it("does not list deeper than it reads", async () => {
		const dir = await folder({
			"SKILL.md": skillMd("deep"),
			[`${"d/".repeat(10)}deep.md`]: "x",
			"top.md": "t",
		});
		expect(await (await readSkill(dir)).files.list()).toEqual(["top.md"]);
	});

	it.each([
		["a folder that does not exist", null, /the folder does not exist/],
		["no SKILL.md", { "notes.md": "x" }, /it has no SKILL.md/],
		[
			"a SKILL.md that is a folder",
			{ "SKILL.md/x": "x" },
			/'SKILL.md' is not a file/,
		],
		[
			"no frontmatter",
			{ "SKILL.md": "# Title\n" },
			/does not start with a --- frontmatter/,
		],
		[
			"no description",
			{ "SKILL.md": "---\nname: a\n---\nbody" },
			/has no description/,
		],
		["a bad name", { "SKILL.md": skillMd("A_B") }, /a skill name/],
		[
			"no instructions",
			{ "SKILL.md": "---\nname: a\ndescription: d\n---\n" },
			/has no instructions/,
		],
		[
			"a tool module without tools",
			{ "SKILL.md": skillMd("a"), "tools/x.mjs": "export const y = 1;\n" },
			/tools\/x.mjs must export a tool/,
		],
		[
			"a tool module exporting an empty list",
			{ "SKILL.md": skillMd("a"), "tools/x.mjs": "export default [];\n" },
			/must export a tool/,
		],
		[
			"a tool module that throws",
			{ "SKILL.md": skillMd("a"), "tools/x.mjs": "throw new Error('boom');\n" },
			/tools\/x.mjs failed to load: boom/,
		],
		[
			"a tool module that throws a string",
			{ "SKILL.md": skillMd("a"), "tools/x.mjs": "throw 'boom';\n" },
			/failed to load: boom/,
		],
		[
			"two tools under one name",
			{
				"SKILL.md": skillMd("a"),
				"tools/x.mjs": plainTool("t"),
				"tools/y.mjs": plainTool("t"),
			},
			/has two tools named 't'/,
		],
	])("refuses %s", async (_what, files, message) => {
		const dir =
			files === null
				? join(tmpdir(), "polaris-no-such-skill")
				: await folder(files);
		const error = await rejection(readSkill(dir));
		expect(error).toBeInstanceOf(errors.E_POLARIS_INVALID_SKILL);
		expect(String(error)).toMatch(message);
	});

	it("skips declaration, test, hidden and nested files in tools/", async () => {
		const dir = await folder({
			"SKILL.md": skillMd("a"),
			"tools/a.mjs": plainTool("a"),
			"tools/a.d.ts": "throw new Error('imported');\n",
			"tools/a.test.mjs": "throw new Error('imported');\n",
			"tools/.b.mjs": "throw new Error('imported');\n",
			"tools/sub/c.mjs": "throw new Error('imported');\n",
		});
		expect((await readSkill(dir)).tools.map((item) => item.name)).toEqual([
			"a",
		]);
	});
});

describe("readSkills", () => {
	it("reads every sub-folder that holds a SKILL.md", async () => {
		const skills = await readSkills(fixtures);
		expect(skills.map((skill) => skill.name)).toEqual(["payroll", "vat"]);
	});

	it("refuses two skills under one name, and a folder that does not exist", async () => {
		const dir = await folder({
			"one/SKILL.md": skillMd("same"),
			"two/SKILL.md": skillMd("same"),
			".hidden/SKILL.md": skillMd("hidden"),
			"file.md": "x",
		});
		expect(String(await rejection(readSkills(dir)))).toMatch(
			/another skill of .* is named 'same'/,
		);
		const missing = await rejection(readSkills(join(dir, "nope")));
		expect(missing).toBeInstanceOf(errors.E_POLARIS_INVALID_SKILL);
	});
});

describe("useSkills", () => {
	const vat = defineSkill({
		name: "vat",
		description: "Swiss VAT rates:\n  compute a price with VAT.",
		instructions: "The standard rate is 8.1%.",
	});

	it("puts only the names and descriptions in the system prompt", async () => {
		const payroll = await readSkill(payrollDir);
		const kit = useSkills([payroll, vat]);
		expect(kit.system).toContain("call load_skill with its name");
		expect(kit.system).toContain(
			"- payroll: Compute a Swiss payslip. Use it for any salary question.",
		);
		expect(kit.system).toContain(
			"- vat: Swiss VAT rates: compute a price with VAT.",
		);
		expect(kit.system).not.toContain("Ask for the canton");
		expect(kit.tools.map((item) => item.name)).toEqual([
			"load_skill",
			"read_skill_file",
		]);
		expect(kit.inactiveTools).toEqual([]);
		expect(kit.skills).toEqual([payroll, vat]);
	});

	it("loads a skill when the model asks, and lets its tools in from the next request", async () => {
		const { polaris, fake } = app();
		const kit = useSkills([await readSkill(payrollDir), vat]);
		fake
			.callTool("social_rate", { canton: "GE" })
			.callTool("load_skill", { name: "payroll" })
			.callTool("read_skill_file", {
				skill: "payroll",
				path: "reference/avs.md",
			})
			.callTool("social_rate", { canton: "GE" })
			.reply("Done.");
		const result = await polaris.run({
			...ask(),
			system: kit.system,
			tools: kit.tools,
			inactiveTools: kit.inactiveTools,
		});
		expect(result.response.text).toBe("Done.");
		const base = ["load_skill", "read_skill_file"];
		const loaded = [...base, "social_rate", "withholding_tax"];
		expect(fake.requests.map(toolNames)).toEqual([
			base,
			base,
			loaded,
			loaded,
			loaded,
		]);
		// Before the skill is loaded, its tool is unknown to the run.
		expect(answered(fake.requests, 1)).toEqual([
			"There is no tool named 'social_rate'.",
		]);
		const body = answered(fake.requests, 2)[0] ?? "";
		expect(body).toContain('<skill name="payroll">\n# Payroll');
		expect(body).toContain("- reference/avs.md\n- scripts/compute.sh");
		expect(body).toContain(
			"Tools available from your next turn: social_rate, withholding_tax.",
		);
		expect(answered(fake.requests, 3)[0]).toContain("The AVS rate is 5.3%.");
		expect(answered(fake.requests, 4)).toEqual(["GE: 5.3%"]);
		expect(fake.requests[0]?.system).toBe(kit.system);
		// A skill's scripts are text: nothing ran them.
		expect(existsSync(join(payrollDir, "RAN"))).toBe(false);
	});

	it("sends the skills' tools from the start with sendTools: 'from-start', callable once loaded", async () => {
		const { polaris, fake } = app();
		const payroll = defineSkill({
			name: "payroll",
			description: "Payslips",
			instructions: "Use social_rate.",
			tools: [tool("social_rate", "5.3%")],
		});
		const kit = useSkills([payroll, vat], { sendTools: "from-start" });
		expect(kit.inactiveTools.map((item) => item.name)).toEqual(["social_rate"]);
		fake
			.callTool("social_rate", {})
			.callTool("load_skill", { name: "payroll" })
			.callTool("load_skill", { name: "payroll" })
			.callTool("social_rate", {})
			.reply("Done.");
		await polaris.run({
			...ask(),
			tools: kit.tools,
			inactiveTools: kit.inactiveTools,
		});
		const sent = ["load_skill", "read_skill_file", "social_rate"];
		expect(fake.requests.map(toolNames)).toEqual([
			sent,
			sent,
			sent,
			sent,
			sent,
		]);
		expect(answered(fake.requests, 1)).toEqual([
			"The tool 'social_rate' is not available yet.",
		]);
		// Loading twice is harmless.
		expect(answered(fake.requests, 3)[0]).toContain("Use social_rate.");
		expect(answered(fake.requests, 4)).toEqual(["5.3%"]);
	});

	it("answers a refused read or an unknown skill with a tool error the model reads", async () => {
		const { polaris, fake } = app();
		const onToolError = vi.fn();
		const broken: PolarisSkill = {
			...vat,
			name: "broken",
			files: {
				list: () => Promise.reject(new Error("disk gone")),
				read: () => Promise.reject(new Error("disk gone at /secret/path")),
			},
		};
		const kit = useSkills([await readSkill(payrollDir), broken]);
		fake
			.reply({
				toolCalls: [
					{
						name: "read_skill_file",
						input: { skill: "payroll", path: "../vat/SKILL.md" },
					},
					{
						name: "read_skill_file",
						input: { skill: "broken", path: "a.md" },
					},
					{ name: "load_skill", input: { name: "nope" } },
					{ name: "load_skill", input: { name: "broken" } },
				],
			})
			.reply("Done.");
		await polaris.run({ ...ask(), tools: kit.tools }, { onToolError });
		const [outside, failed, unknown, loaded] = answered(fake.requests, 1);
		expect(outside).toMatch(/is not a path within the skill 'payroll'/);
		expect(failed).toBe("The tool failed.");
		expect(unknown).toMatch(/^Invalid input/);
		// A skill whose files cannot be listed still loads.
		expect(loaded).toBe(
			'<skill name="broken">\nThe standard rate is 8.1%.\n</skill>',
		);
		expect(onToolError).toHaveBeenCalledTimes(3);
	});

	it.each([
		[
			"something other than a skill",
			() => [{ name: "x" }],
			/must be built by defineSkill/,
		],
		[
			"two skills under one name",
			() => [vat, vat],
			/two skills are named 'vat'/,
		],
		[
			"one tool name in two skills",
			() => [
				defineSkill({
					name: "a",
					description: "d",
					instructions: "i",
					tools: [tool("t")],
				}),
				defineSkill({
					name: "b",
					description: "d",
					instructions: "i",
					tools: [tool("t")],
				}),
			],
			/the skill 'b' has a tool named 't', as the skill 'a' does/,
		],
		[
			"a tool named as polaris's",
			() => [
				defineSkill({
					name: "a",
					description: "d",
					instructions: "i",
					tools: [tool("load_skill")],
				}),
			],
			/a tool named 'load_skill', as polaris does/,
		],
		["no skill", () => [], /needs a skill/],
		[
			"too many skills",
			() =>
				Array.from({ length: MAX_SKILLS + 1 }, (_, i) =>
					defineSkill({ name: `s${i}`, description: "d", instructions: "i" }),
				),
			/at most 64 skills/,
		],
	])("refuses %s", (_what, skills, message) => {
		const given = asRequested<PolarisSkill[]>(skills());
		expect(() => useSkills(given)).toThrow(errors.E_POLARIS_INVALID_REQUEST);
		expect(() => useSkills(given)).toThrow(message);
	});
});
