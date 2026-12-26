/**
 * A plain JSON Schema as a {@link StandardSchema}, for tools whose input is
 * described by JSON Schema rather than by a validation library: the tools of
 * an MCP server, of a skill, or any schema written by hand.
 *
 * The schema is checked once, when it is wrapped: every keyword must be one
 * this module checks or a known annotation, so a schema is never half-checked.
 * The input is then checked against it on every call.
 */

import { E_POLARIS_INVALID_REQUEST } from "./errors.js";
import type { SchemaIssue, StandardSchema } from "./schema.js";
import type { JsonSchema } from "./types.js";

/** Keywords that constrain a value: each one is checked. */
const ASSERTIONS = new Set([
	"type",
	"enum",
	"const",
	"properties",
	"required",
	"additionalProperties",
	"patternProperties",
	"propertyNames",
	"minProperties",
	"maxProperties",
	"items",
	"prefixItems",
	"minItems",
	"maxItems",
	"uniqueItems",
	"contains",
	"minLength",
	"maxLength",
	"pattern",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"anyOf",
	"oneOf",
	"allOf",
	"not",
	"$ref",
	"$defs",
	"definitions",
]);

/**
 * Keywords that describe without constraining. `format` is one, as JSON Schema
 * itself has it by default: it is sent to the provider, and not checked.
 */
const ANNOTATIONS = new Set([
	"$schema",
	"$id",
	"$comment",
	"title",
	"description",
	"default",
	"examples",
	"deprecated",
	"readOnly",
	"writeOnly",
	"format",
	"contentMediaType",
	"contentEncoding",
]);

/** The keywords {@link jsonSchema} checks, and the annotations it accepts. */
export const JSON_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
	...ASSERTIONS,
	...ANNOTATIONS,
]);

const TYPES = new Set([
	"object",
	"array",
	"string",
	"number",
	"integer",
	"boolean",
	"null",
]);

/** A schema larger than this, as JSON, is refused. */
const MAX_SCHEMA_LENGTH = 256 * 1024;
/** Schemas nested deeper than this are refused. */
const MAX_SCHEMA_DEPTH = 32;
/** Input nested deeper than this is refused rather than walked. */
const MAX_VALUE_DEPTH = 64;
/** At most this many issues are reported for one input. */
const MAX_ISSUES = 20;

type Schema = boolean | { readonly [key: string]: unknown };
type Path = readonly (string | number)[];

interface Check {
	readonly root: Schema;
	readonly issues: SchemaIssue[];
}

/**
 * Wrap a JSON Schema so polaris can use it where it takes a Standard Schema:
 *
 *   defineTool({
 *     name: 'weather',
 *     description: 'The weather in a city',
 *     schema: jsonSchema<{ city: string }>({
 *       type: 'object',
 *       properties: { city: { type: 'string' } },
 *       required: ['city'],
 *     }),
 *     run: ({ city }) => weather.in(city),
 *   })
 *
 * `T` is what the input is typed as; nothing checks that it matches the
 * schema. The input is handed over as it came: defaults are not filled in.
 * Throws `E_POLARIS_INVALID_REQUEST` for a schema it cannot fully check.
 */
export function jsonSchema<T = Record<string, unknown>>(
	schema: JsonSchema,
	label = "a JSON Schema",
): StandardSchema<T> {
	const root = checkSchema(schema, label);
	const sent: Record<string, unknown> = Object.fromEntries(
		Object.entries(schema).filter(([key]) => key !== "$schema"),
	);
	return {
		"~standard": {
			version: 1,
			vendor: "polaris",
			validate(value) {
				const check: Check = { root, issues: [] };
				validate(check, root, value, [], 0);
				return check.issues.length === 0
					? { value: value as T }
					: { issues: check.issues };
			},
			jsonSchema: {
				input: () => structuredClone(sent),
			},
		},
	};
}

// ---------------------------------------------------------------- the schema

function refuse(label: string, problem: string): never {
	throw new E_POLARIS_INVALID_REQUEST([`${label}: ${problem}`]);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSchema(value: unknown): value is Schema {
	return typeof value === "boolean" || isObject(value);
}

/** The schemas of a list keyword; `checkSchema` already refused anything else. */
function schemasOf(value: unknown): Schema[] {
	return Array.isArray(value) ? value.filter(isSchema) : [];
}

/** The strings of `type` or `required`, given as one or as a list. */
function stringsOf(value: unknown): string[] {
	const list: unknown[] = Array.isArray(value) ? value : [value];
	return list.filter((item) => typeof item === "string");
}

function checkSchema(schema: unknown, label: string): Schema {
	if (!isObject(schema)) refuse(label, "the schema must be an object");
	let length: number;
	try {
		length = JSON.stringify(schema).length;
	} catch {
		refuse(label, "the schema is not plain JSON");
	}
	if (length > MAX_SCHEMA_LENGTH) {
		refuse(label, `the schema is longer than ${MAX_SCHEMA_LENGTH} characters`);
	}
	walkSchema(schema, schema, "#", 0, label);
	return schema;
}

function walkSchema(
	root: Record<string, unknown>,
	schema: unknown,
	at: string,
	depth: number,
	label: string,
): void {
	if (typeof schema === "boolean") return;
	if (!isObject(schema)) refuse(label, `${at} is not a schema`);
	if (depth > MAX_SCHEMA_DEPTH) {
		refuse(label, `the schema is nested deeper than ${MAX_SCHEMA_DEPTH}`);
	}
	const sub = (value: unknown, path: string) =>
		walkSchema(root, value, path, depth + 1, label);
	for (const [key, value] of Object.entries(schema)) {
		const where = `${at}/${key}`;
		if (!JSON_SCHEMA_KEYWORDS.has(key)) {
			refuse(
				label,
				`the keyword '${key}' at ${at} is not one polaris checks; a schema is never half-checked`,
			);
		}
		switch (key) {
			case "$id":
				if (at !== "#") refuse(label, `'$id' is only taken at the root`);
				break;
			case "type": {
				const types = Array.isArray(value) ? value : [value];
				if (
					types.length === 0 ||
					!types.every((type) => typeof type === "string" && TYPES.has(type))
				) {
					refuse(label, `${where} must name JSON Schema types`);
				}
				break;
			}
			case "enum":
				if (!Array.isArray(value) || value.length === 0) {
					refuse(label, `${where} must be a non-empty array`);
				}
				break;
			case "required":
				if (
					!Array.isArray(value) ||
					!value.every((name) => typeof name === "string")
				) {
					refuse(label, `${where} must be an array of property names`);
				}
				break;
			case "properties":
			case "patternProperties":
			case "$defs":
			case "definitions":
				if (!isObject(value)) refuse(label, `${where} must be an object`);
				for (const [name, child] of Object.entries(value)) {
					if (key === "patternProperties") compilePattern(name, where, label);
					sub(child, `${where}/${name}`);
				}
				break;
			case "additionalProperties":
			case "propertyNames":
			case "contains":
			case "not":
				sub(value, where);
				break;
			case "items":
				if (Array.isArray(value)) {
					refuse(
						label,
						`${where} must be one schema; use 'prefixItems' for a tuple`,
					);
				}
				sub(value, where);
				break;
			case "prefixItems":
			case "anyOf":
			case "oneOf":
			case "allOf":
				if (!Array.isArray(value) || value.length === 0) {
					refuse(label, `${where} must be a non-empty array of schemas`);
				}
				value.forEach((child, index) => {
					sub(child, `${where}/${index}`);
				});
				break;
			case "minProperties":
			case "maxProperties":
			case "minItems":
			case "maxItems":
			case "minLength":
			case "maxLength":
				if (
					typeof value !== "number" ||
					!Number.isSafeInteger(value) ||
					value < 0
				) {
					refuse(label, `${where} must be a non-negative integer`);
				}
				break;
			case "minimum":
			case "maximum":
			case "exclusiveMinimum":
			case "exclusiveMaximum":
				if (typeof value !== "number" || !Number.isFinite(value)) {
					refuse(label, `${where} must be a number`);
				}
				break;
			case "multipleOf":
				if (typeof value !== "number" || !(value > 0) || value === Infinity) {
					refuse(label, `${where} must be a positive number`);
				}
				break;
			case "uniqueItems":
				if (typeof value !== "boolean") {
					refuse(label, `${where} must be a boolean`);
				}
				break;
			case "pattern":
				if (typeof value !== "string") {
					refuse(label, `${where} must be a string`);
				}
				compilePattern(value, where, label);
				break;
			case "$ref":
				if (typeof value !== "string" || resolve(root, value) === undefined) {
					refuse(
						label,
						`${where} must point inside the schema ('#/$defs/...'), and to something there`,
					);
				}
				break;
		}
	}
}

function compilePattern(pattern: string, where: string, label: string): RegExp {
	try {
		return new RegExp(pattern, "u");
	} catch {
		return refuse(label, `${where} is not a valid regular expression`);
	}
}

/** The schema a local `$ref` (`#`, `#/$defs/name`, ...) points to. */
function resolve(root: Schema, ref: string): Schema | undefined {
	if (ref === "#") return root;
	if (!ref.startsWith("#/")) return undefined;
	let target: unknown = root;
	for (const raw of ref.slice(2).split("/")) {
		const segment = decodeURIComponent(raw)
			.replaceAll("~1", "/")
			.replaceAll("~0", "~");
		if (!isObject(target) || !Object.hasOwn(target, segment)) return undefined;
		target = target[segment];
	}
	return typeof target === "boolean" || isObject(target) ? target : undefined;
}

// ----------------------------------------------------------------- the input

function report(check: Check, path: Path, message: string): void {
	if (check.issues.length < MAX_ISSUES) check.issues.push({ message, path });
}

/** Whether `value` passes `schema`, without reporting anything. */
function passes(check: Check, schema: Schema, value: unknown, depth: number) {
	const quiet: Check = { root: check.root, issues: [] };
	validate(quiet, schema, value, [], depth);
	return quiet.issues.length === 0;
}

const patterns = new Map<string, RegExp>();

function regex(pattern: string): RegExp {
	let compiled = patterns.get(pattern);
	if (compiled === undefined) {
		compiled = new RegExp(pattern, "u");
		if (patterns.size > 1000) patterns.clear();
		patterns.set(pattern, compiled);
	}
	return compiled;
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") {
		return Number.isInteger(value) ? "integer" : "number";
	}
	return typeof value;
}

function hasType(value: unknown, type: string): boolean {
	const actual = typeOf(value);
	if (type === "number") return actual === "number" || actual === "integer";
	return actual === type;
}

/** JSON with sorted keys, so equal values give equal strings. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function validate(
	check: Check,
	schema: Schema,
	value: unknown,
	path: Path,
	depth: number,
): void {
	if (schema === true) return;
	if (schema === false) {
		report(check, path, "is not allowed");
		return;
	}
	if (depth > MAX_VALUE_DEPTH) {
		report(check, path, `is nested deeper than ${MAX_VALUE_DEPTH}`);
		return;
	}
	const next = depth + 1;
	const s = schema;

	if (typeof s.$ref === "string") {
		const target = resolve(check.root, s.$ref);
		if (target !== undefined) validate(check, target, value, path, next);
	}

	if (s.type !== undefined) {
		const types = stringsOf(s.type);
		if (!types.some((type) => hasType(value, type))) {
			report(check, path, `must be ${types.join(" or ")}`);
			return;
		}
	}
	if (s.const !== undefined && canonical(s.const) !== canonical(value)) {
		report(check, path, `must be ${JSON.stringify(s.const)}`);
	}
	if (Array.isArray(s.enum)) {
		const wanted = canonical(value);
		if (!s.enum.some((option) => canonical(option) === wanted)) {
			report(
				check,
				path,
				`must be one of ${s.enum.map((option) => JSON.stringify(option)).join(", ")}`,
			);
		}
	}

	if (typeof value === "string") checkString(check, s, value, path);
	if (typeof value === "number") checkNumber(check, s, value, path);
	if (Array.isArray(value)) checkArray(check, s, value, path, next);
	else if (isObject(value)) checkObject(check, s, value, path, next);

	if (Array.isArray(s.allOf)) {
		for (const part of schemasOf(s.allOf)) {
			validate(check, part, value, path, next);
		}
	}
	if (Array.isArray(s.anyOf)) {
		const options = schemasOf(s.anyOf);
		if (!options.some((option) => passes(check, option, value, next))) {
			report(check, path, "does not match any of the allowed shapes");
		}
	}
	if (Array.isArray(s.oneOf)) {
		const matching = schemasOf(s.oneOf).filter((option) =>
			passes(check, option, value, next),
		).length;
		if (matching !== 1) {
			report(
				check,
				path,
				matching === 0
					? "does not match any of the allowed shapes"
					: "matches more than one of the allowed shapes",
			);
		}
	}
	if (isSchema(s.not) && passes(check, s.not, value, next)) {
		report(check, path, "matches a shape that is not allowed");
	}
}

function checkString(
	check: Check,
	s: Record<string, unknown>,
	value: string,
	path: Path,
): void {
	const length =
		typeof s.minLength === "number" || typeof s.maxLength === "number"
			? [...value].length
			: 0;
	if (typeof s.minLength === "number" && length < s.minLength) {
		report(check, path, `must be at least ${s.minLength} characters`);
	}
	if (typeof s.maxLength === "number" && length > s.maxLength) {
		report(check, path, `must be at most ${s.maxLength} characters`);
	}
	if (typeof s.pattern === "string" && !regex(s.pattern).test(value)) {
		report(check, path, `must match ${s.pattern}`);
	}
}

function checkNumber(
	check: Check,
	s: Record<string, unknown>,
	value: number,
	path: Path,
): void {
	if (typeof s.minimum === "number" && value < s.minimum) {
		report(check, path, `must be at least ${s.minimum}`);
	}
	if (typeof s.maximum === "number" && value > s.maximum) {
		report(check, path, `must be at most ${s.maximum}`);
	}
	if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) {
		report(check, path, `must be more than ${s.exclusiveMinimum}`);
	}
	if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) {
		report(check, path, `must be less than ${s.exclusiveMaximum}`);
	}
	if (typeof s.multipleOf === "number") {
		const quotient = value / s.multipleOf;
		if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
			report(check, path, `must be a multiple of ${s.multipleOf}`);
		}
	}
}

function checkArray(
	check: Check,
	s: Record<string, unknown>,
	value: readonly unknown[],
	path: Path,
	depth: number,
): void {
	if (typeof s.minItems === "number" && value.length < s.minItems) {
		report(check, path, `must have at least ${s.minItems} items`);
	}
	if (typeof s.maxItems === "number" && value.length > s.maxItems) {
		report(check, path, `must have at most ${s.maxItems} items`);
	}
	const prefix = schemasOf(s.prefixItems);
	value.forEach((item, index) => {
		const itemSchema = index < prefix.length ? prefix[index] : s.items;
		if (isSchema(itemSchema)) {
			validate(check, itemSchema, item, [...path, index], depth);
		}
	});
	if (s.uniqueItems === true) {
		const seen = new Set(value.map(canonical));
		if (seen.size !== value.length) {
			report(check, path, "must not repeat an item");
		}
	}
	const { contains } = s;
	if (
		isSchema(contains) &&
		!value.some((item) => passes(check, contains, item, depth))
	) {
		report(check, path, "must contain an item of the expected shape");
	}
}

function checkObject(
	check: Check,
	s: Record<string, unknown>,
	value: Record<string, unknown>,
	path: Path,
	depth: number,
): void {
	const keys = Object.keys(value);
	if (typeof s.minProperties === "number" && keys.length < s.minProperties) {
		report(check, path, `must have at least ${s.minProperties} properties`);
	}
	if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) {
		report(check, path, `must have at most ${s.maxProperties} properties`);
	}
	if (Array.isArray(s.required)) {
		for (const name of stringsOf(s.required)) {
			if (!Object.hasOwn(value, name)) {
				report(check, [...path, name], "is required");
			}
		}
	}
	const properties = isObject(s.properties) ? s.properties : {};
	const patterned = isObject(s.patternProperties)
		? Object.entries(s.patternProperties)
		: [];
	for (const key of keys) {
		const at = [...path, key];
		if (isSchema(s.propertyNames)) {
			validate(check, s.propertyNames, key, at, depth);
		}
		let known = false;
		if (Object.hasOwn(properties, key)) {
			known = true;
			const child: unknown = properties[key];
			if (isSchema(child)) validate(check, child, value[key], at, depth);
		}
		for (const [pattern, child] of patterned) {
			if (regex(pattern).test(key)) {
				known = true;
				if (isSchema(child)) validate(check, child, value[key], at, depth);
			}
		}
		if (!known && s.additionalProperties !== undefined) {
			if (s.additionalProperties === false) {
				report(check, at, "is not an expected property");
			} else if (isSchema(s.additionalProperties)) {
				validate(check, s.additionalProperties, value[key], at, depth);
			}
		}
	}
}
