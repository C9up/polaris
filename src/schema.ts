/**
 * The schemas polaris takes, for a tool's input and for a structured answer:
 * anything that implements Standard Schema v1 (validation) and Standard JSON
 * Schema v1 (its JSON Schema), as rune's validators do. polaris imports no
 * validation library.
 */

import { E_POLARIS_INVALID_REQUEST } from "./errors.js";
import type { JsonSchema } from "./types.js";

/** One problem a schema found in a value. */
export interface SchemaIssue {
	readonly message: string;
	readonly path?: readonly unknown[];
}

/** What a Standard Schema's `validate` answers. */
export type SchemaResult<Output> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: readonly SchemaIssue[] };

/** The slice of Standard Schema v1 and Standard JSON Schema v1 polaris uses. */
export interface StandardSchema<Output = unknown> {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		validate(
			value: unknown,
		): SchemaResult<Output> | Promise<SchemaResult<Output>>;
		readonly jsonSchema: {
			input(options?: { readonly target?: string }): Record<string, unknown>;
		};
	};
}

/** The value a schema hands back once it accepted the input. */
export type SchemaOutput<S extends StandardSchema> = Extract<
	Awaited<ReturnType<S["~standard"]["validate"]>>,
	{ readonly value: unknown }
>["value"];

/**
 * The JSON Schema of what `schema` accepts, checked to describe an object
 * (what providers take for a tool's input and a structured answer), without
 * its `$schema` key, which some providers refuse.
 */
export function objectJsonSchema(
	schema: StandardSchema,
	label: string,
): JsonSchema {
	const standard = schema["~standard"];
	if (
		standard?.version !== 1 ||
		typeof standard.validate !== "function" ||
		typeof standard.jsonSchema?.input !== "function"
	) {
		throw new E_POLARIS_INVALID_REQUEST([
			`the schema of ${label} must implement Standard Schema v1 and Standard JSON Schema v1 (a rune schema does)`,
		]);
	}
	const jsonSchema: JsonSchema = Object.fromEntries(
		Object.entries(standard.jsonSchema.input()).filter(
			([key]) => key !== "$schema",
		),
	);
	if (jsonSchema.type !== "object") {
		throw new E_POLARIS_INVALID_REQUEST([
			`the schema of ${label} must describe an object`,
		]);
	}
	return jsonSchema;
}

/** `canton: too short; age: not a number`: issues as one line a model can act on. */
export function describeIssues(issues: readonly SchemaIssue[]): string {
	return issues
		.map((issue) => {
			const path = (issue.path ?? [])
				.map((segment) =>
					typeof segment === "object" && segment !== null && "key" in segment
						? String(segment.key)
						: String(segment),
				)
				.join(".");
			return path === "" ? issue.message : `${path}: ${issue.message}`;
		})
		.join("; ");
}
