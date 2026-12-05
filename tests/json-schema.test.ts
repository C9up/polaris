import rune from "@c9up/rune";
import { describe, expect, expectTypeOf, it } from "vitest";
import { JSON_SCHEMA_KEYWORDS, jsonSchema } from "../src/json-schema.js";
import { Polaris } from "../src/Polaris.js";
import { createResponse } from "../src/response.js";
import type { SchemaResult } from "../src/schema.js";
import { defineTool } from "../src/tools.js";
import type { ChatRequest, JsonSchema, ToolCallPart } from "../src/types.js";
import { ask, makeDriver } from "./helpers.js";

async function check(schema: JsonSchema, value: unknown) {
	const result = (await jsonSchema(schema)["~standard"].validate(
		value,
	)) as SchemaResult<unknown>;
	return result.issues === undefined
		? "ok"
		: result.issues.map((issue) =>
				[...(issue.path ?? []), issue.message].join(" "),
			);
}

const object = (properties: Record<string, unknown>, extra = {}) => ({
	type: "object",
	properties,
	...extra,
});

describe("jsonSchema: the input", () => {
	it.each<[string, JsonSchema, unknown, "ok" | string[]]>([
		["a valid object", object({ a: { type: "string" } }), { a: "x" }, "ok"],
		[
			"a wrong type",
			object({ a: { type: "string" } }),
			{ a: 1 },
			["a must be string"],
		],
		[
			"a missing property",
			object({}, { required: ["a"] }),
			{},
			["a is required"],
		],
		[
			"an unexpected property",
			object({}, { additionalProperties: false }),
			{ b: 1 },
			["b is not an expected property"],
		],
		[
			"an additional property of the wrong shape",
			object({}, { additionalProperties: { type: "number" } }),
			{ b: "x" },
			["b must be number"],
		],
		[
			"an integer as a number",
			object({ n: { type: "number" } }),
			{ n: 3 },
			"ok",
		],
		[
			"a fraction as an integer",
			object({ n: { type: "integer" } }),
			{ n: 1.5 },
			["n must be integer"],
		],
		[
			"a union of types",
			object({ n: { type: ["string", "null"] } }),
			{ n: null },
			"ok",
		],
		[
			"an enum",
			object({ c: { enum: ["GE", "VD"] } }),
			{ c: "ZH" },
			['c must be one of "GE", "VD"'],
		],
		["a const", object({ c: { const: { a: [1] } } }), { c: { a: [1] } }, "ok"],
		[
			"a short string",
			object({ s: { minLength: 2 } }),
			{ s: "é" },
			["s must be at least 2 characters"],
		],
		[
			"a long string",
			object({ s: { maxLength: 1 } }),
			{ s: "ab" },
			["s must be at most 1 characters"],
		],
		[
			"a pattern",
			object({ s: { pattern: "^[A-Z]{2}$" } }),
			{ s: "ge" },
			["s must match ^[A-Z]{2}$"],
		],
		[
			"bounds",
			object({ n: { minimum: 1, maximum: 3 } }),
			{ n: 4 },
			["n must be at most 3"],
		],
		[
			"exclusive bounds",
			object({ n: { exclusiveMinimum: 0, exclusiveMaximum: 1 } }),
			{ n: 0 },
			["n must be more than 0"],
		],
		["a multiple", object({ n: { multipleOf: 0.1 } }), { n: 0.3 }, "ok"],
		[
			"not a multiple",
			object({ n: { multipleOf: 2 } }),
			{ n: 3 },
			["n must be a multiple of 2"],
		],
		[
			"array items",
			object({ l: { type: "array", items: { type: "string" }, maxItems: 2 } }),
			{ l: ["a", 1, "c"] },
			["l must have at most 2 items", "l 1 must be string"],
		],
		[
			"a tuple",
			object({ t: { prefixItems: [{ type: "string" }, { type: "number" }] } }),
			{ t: ["a", "b"] },
			["t 1 must be number"],
		],
		[
			"unique items",
			object({ l: { uniqueItems: true } }),
			{
				l: [
					{ a: 1, b: 2 },
					{ b: 2, a: 1 },
				],
			},
			["l must not repeat an item"],
		],
		[
			"contains",
			object({ l: { contains: { const: 1 } } }),
			{ l: [2] },
			["l must contain an item of the expected shape"],
		],
		[
			"anyOf",
			object({ v: { anyOf: [{ type: "string" }, { type: "number" }] } }),
			{ v: true },
			["v does not match any of the allowed shapes"],
		],
		[
			"oneOf twice",
			object({ v: { oneOf: [{ type: "number" }, { type: "integer" }] } }),
			{ v: 1 },
			["v matches more than one of the allowed shapes"],
		],
		[
			"oneOf once",
			object({ v: { oneOf: [{ type: "string" }, { type: "integer" }] } }),
			{ v: 1 },
			"ok",
		],
		[
			"allOf",
			object({ v: { allOf: [{ minimum: 0 }, { maximum: 1 }] } }),
			{ v: 2 },
			["v must be at most 1"],
		],
		[
			"not",
			object({ v: { not: { type: "null" } } }),
			{ v: null },
			["v matches a shape that is not allowed"],
		],
		[
			"patternProperties",
			object(
				{},
				{
					patternProperties: { "^x_": { type: "number" } },
					additionalProperties: false,
				},
			),
			{ x_a: "s", y: 1 },
			["x_a must be number", "y is not an expected property"],
		],
		[
			"propertyNames",
			object({}, { propertyNames: { maxLength: 2 } }),
			{ abc: 1 },
			["abc must be at most 2 characters"],
		],
		[
			"property counts",
			object({}, { minProperties: 1 }),
			{},
			["must have at least 1 properties"],
		],
		[
			"a $ref into $defs",
			{
				...object({ a: { $ref: "#/$defs/canton" } }),
				$defs: { canton: { enum: ["GE"] } },
			},
			{ a: "VD" },
			['a must be one of "GE"'],
		],
		[
			"a draft-07 definitions $ref",
			{
				...object({ a: { $ref: "#/definitions/n" } }),
				definitions: { n: { type: "number" } },
			},
			{ a: 1 },
			"ok",
		],
		["a false schema", object({ a: false }), { a: 1 }, ["a is not allowed"]],
		[
			"annotations, format left unchecked",
			object({
				d: {
					type: "string",
					format: "date",
					description: "a day",
					default: "x",
				},
			}),
			{ d: "not a date" },
			"ok",
		],
		["a non-object root value", object({}), [], ["must be object"]],
	])("%s", async (_case, schema, value, expected) => {
		expect(await check(schema, value)).toEqual(expected);
	});

	it("stops a recursive schema on deep input instead of walking it", async () => {
		const schema = {
			type: "object",
			properties: { next: { $ref: "#" } },
		};
		let deep: Record<string, unknown> = {};
		for (let i = 0; i < 100; i += 1) deep = { next: deep };
		const issues = await check(schema, deep);
		expect(issues).not.toBe("ok");
		expect(String(issues)).toMatch(/nested deeper than 64/);
	});

	it("reports at most 20 issues", async () => {
		const value = Object.fromEntries(
			Array.from({ length: 50 }, (_, i) => [`k${i}`, 1]),
		);
		const issues = await check(
			object({}, { additionalProperties: false }),
			value,
		);
		expect(issues).toHaveLength(20);
	});

	it("hands the input over as it came, without filling in defaults", async () => {
		const schema = jsonSchema<{ a?: string }>(
			object({ a: { type: "string", default: "x" } }),
		);
		expectTypeOf(schema).toMatchTypeOf<{ "~standard": unknown }>();
		const result = await schema["~standard"].validate({});
		expect(result).toEqual({ value: {} });
	});
});

describe("jsonSchema: the schema", () => {
	it.each<[string, unknown, RegExp]>([
		[
			"a keyword it does not check",
			object({ a: { if: {} } }),
			/'if' at #\/properties\/a is not one polaris checks/,
		],
		[
			"a nullable from OpenAPI",
			object({ a: { nullable: true } }),
			/'nullable'/,
		],
		["a tuple in items", object({ a: { items: [{}] } }), /use 'prefixItems'/],
		[
			"an unknown type",
			object({ a: { type: "date" } }),
			/must name JSON Schema types/,
		],
		[
			"a bad pattern",
			object({ a: { pattern: "(" } }),
			/not a valid regular expression/,
		],
		[
			"a bad patternProperties key",
			object({}, { patternProperties: { "[": {} } }),
			/not a valid regular expression/,
		],
		[
			"a remote $ref",
			object({ a: { $ref: "https://example.com/s.json" } }),
			/must point inside the schema/,
		],
		[
			"a dangling $ref",
			object({ a: { $ref: "#/$defs/missing" } }),
			/must point inside the schema/,
		],
		[
			"a draft-04 exclusiveMinimum",
			object({ a: { exclusiveMinimum: true } }),
			/must be a number/,
		],
		[
			"a negative minLength",
			object({ a: { minLength: -1 } }),
			/non-negative integer/,
		],
		["a zero multipleOf", object({ a: { multipleOf: 0 } }), /positive number/],
		["an empty enum", object({ a: { enum: [] } }), /non-empty array/],
		[
			"a bad required",
			object({}, { required: [1] }),
			/array of property names/,
		],
		[
			"an empty anyOf",
			object({ a: { anyOf: [] } }),
			/non-empty array of schemas/,
		],
		["a nested $id", object({ a: { $id: "x" } }), /only taken at the root/],
		["a schema that is not an object", "string", /must be an object/],
		["a sub-schema that is not a schema", object({ a: 1 }), /is not a schema/],
		[
			"a bad uniqueItems",
			object({ a: { uniqueItems: "yes" } }),
			/must be a boolean/,
		],
		[
			"a bad properties",
			{ type: "object", properties: [] },
			/must be an object/,
		],
	])("refuses %s", (_case, schema, message) => {
		expect(() => jsonSchema(schema as JsonSchema, "tool 't'")).toThrow(message);
	});

	it("refuses a schema nested too deep", () => {
		let schema: Record<string, unknown> = { type: "string" };
		for (let i = 0; i < 40; i += 1) schema = object({ a: schema });
		expect(() => jsonSchema(schema)).toThrow(/nested deeper than 32/);
	});

	it("refuses a schema too large", () => {
		const schema = object({ a: { description: "x".repeat(300_000) } });
		expect(() => jsonSchema(schema)).toThrow(/longer than 262144/);
	});

	it("refuses a schema that is not plain JSON", () => {
		const schema: Record<string, unknown> = { type: "object" };
		schema.properties = { self: schema };
		expect(() => jsonSchema(schema)).toThrow(/not plain JSON/);
	});

	it("lists the keywords it checks", () => {
		expect(JSON_SCHEMA_KEYWORDS.has("anyOf")).toBe(true);
		expect(JSON_SCHEMA_KEYWORDS.has("if")).toBe(false);
	});
});

describe("defineTool with inputSchema", () => {
	const schema = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		properties: { city: { type: "string", minLength: 2 } },
		required: ["city"],
		$defs: { unused: { type: "string" } },
	};
	const weather = defineTool<{ city: string }>({
		name: "weather",
		description: "The weather in a city",
		inputSchema: schema,
		run: ({ city }) => {
			expectTypeOf(city).toEqualTypeOf<string>();
			return `sunny in ${city}`;
		},
	});
	const context = { toolCallId: "c", signal: new AbortController().signal };
	const call = (input: unknown): ToolCallPart => ({
		type: "tool_call",
		id: "c",
		name: "weather",
		input,
	});

	it("sends the schema as it was given, without $schema", () => {
		const { $schema: _, ...sent } = schema;
		expect(weather.definition.inputSchema).toEqual(sent);
	});

	it("runs the handler on valid input and answers invalid input with its issues", async () => {
		expect(await weather.execute(call({ city: "Bern" }), context)).toEqual({
			ok: true,
			content: "sunny in Bern",
		});
		const invalid = await weather.execute(call({ city: "B" }), context);
		expect(invalid.ok).toBe(false);
		expect(invalid.content).toBe(
			"Invalid input: city: must be at least 2 characters",
		);
	});

	it.each([
		[{ inputSchema: { type: "string" } }, /must describe an object/],
		[
			{ inputSchema: { type: "object", properties: { a: { if: {} } } } },
			/not one polaris checks/,
		],
		[{ schema: rune.create({}) }, /takes one of `schema`/],
		[{ inputSchema: undefined }, /takes one of `schema`/],
	])("refuses %j", (override, message) => {
		const spec = {
			name: "t",
			description: "",
			inputSchema: { type: "object" },
			run: () => "",
			...override,
		};
		expect(() => Reflect.apply(defineTool, undefined, [spec])).toThrow(message);
	});

	it("runs next to a rune tool in the same run", async () => {
		const requests: ChatRequest[] = [];
		const turns = [
			createResponse({
				id: "1",
				provider: "test",
				model: "m",
				content: [
					{
						type: "tool_call",
						id: "a",
						name: "weather",
						input: { city: "Bern" },
					},
					{
						type: "tool_call",
						id: "b",
						name: "canton",
						input: { canton: "BE" },
					},
				],
				stopReason: "tool_use",
				usage: { inputTokens: 1, outputTokens: 1 },
			}),
			createResponse({
				id: "2",
				provider: "test",
				model: "m",
				content: [{ type: "text", text: "done" }],
				stopReason: "end",
				usage: { inputTokens: 1, outputTokens: 1 },
			}),
		];
		const polaris = new Polaris({
			default: "main",
			providers: {
				main: () =>
					makeDriver({
						chat: async (request) => {
							requests.push(request);
							const next = turns.shift();
							if (!next) throw new Error("no turn left");
							return next;
						},
					}),
			},
		});
		const canton = defineTool({
			name: "canton",
			description: "",
			schema: rune.create({ canton: rune.string() }),
			run: ({ canton }) => `canton ${canton}`,
		});
		const result = await polaris.run({ ...ask(), tools: [weather, canton] });
		expect(result.response.text).toBe("done");
		const last = requests[1]?.messages.at(-1);
		expect(
			last?.role === "user" && typeof last.content !== "string"
				? last.content.map(
						(part) => part.type === "tool_result" && part.content,
					)
				: [],
		).toEqual(["sunny in Bern", "canton BE"]);
	});
});
