/**
 * The frontmatter of a `SKILL.md`: the YAML block between two `---` lines.
 * polaris reads only what a skill needs: top-level keys whose value is a
 * plain, quoted or block (`|`, `>`) string. A nested map (`metadata:`) or a
 * list is skipped. No YAML library: nothing in a skill runs.
 */

export interface SkillDocument {
	/** The top-level string values, by key. */
	readonly data: Readonly<Record<string, string>>;
	/** What follows the frontmatter. */
	readonly body: string;
}

const KEY = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/;

/** Split a `SKILL.md` into its frontmatter and its body, or `undefined` without one. */
export function parseSkillDocument(text: string): SkillDocument | undefined {
	const lines = text.replace(/^﻿/, "").split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return undefined;
	const close = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
	if (close === -1) return undefined;
	const data: Record<string, string> = {};
	const block = lines.slice(1, close);
	let i = 0;
	while (i < block.length) {
		const line = block[i] ?? "";
		i++;
		const match = KEY.exec(line.trimEnd());
		if (match === null) continue;
		const key = match[1] ?? "";
		const raw = (match[2] ?? "").trim();
		// The lines that belong to this key: indented, or empty.
		const nested: string[] = [];
		while (i < block.length) {
			const next = block[i] ?? "";
			if (next.trim() !== "" && !/^[ \t]/.test(next)) break;
			nested.push(next);
			i++;
		}
		const value = scalar(raw, nested);
		if (value !== undefined) data[key] = value;
	}
	return {
		data,
		body: lines
			.slice(close + 1)
			.join("\n")
			.trim(),
	};
}

function scalar(raw: string, nested: readonly string[]): string | undefined {
	const style = /^([|>])[+-]?$/.exec(raw);
	if (style) {
		const indents = nested
			.filter((line) => line.trim() !== "")
			.map((line) => /^[ \t]*/.exec(line)?.[0].length ?? 0);
		const indent = indents.length > 0 ? Math.min(...indents) : 0;
		const kept = nested.map((line) => line.slice(indent).trimEnd());
		while (kept.at(-1) === "") kept.pop();
		if (style[1] === "|") return kept.join("\n");
		// Folded: lines join with a space, an empty line stays a newline.
		return kept
			.join("\n")
			.replace(/([^\n])\n(?!\n)/g, "$1 ")
			.replace(/\n\n/g, "\n");
	}
	if (raw === "") {
		// A nested map or a list: not a string.
		return undefined;
	}
	if (raw.startsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(raw);
			return typeof parsed === "string" ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	if (raw.startsWith("'")) {
		return raw.endsWith("'") && raw.length >= 2
			? raw.slice(1, -1).replace(/''/g, "'")
			: undefined;
	}
	if (raw.startsWith("[") || raw.startsWith("{")) return undefined;
	// A plain scalar, without a trailing comment; continuation lines fold in.
	const continued = nested
		.map((line) => line.trim())
		.filter((line) => line !== "");
	return [raw.replace(/\s+#.*$/, ""), ...continued].join(" ");
}
