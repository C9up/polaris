import { describe, expect, it } from "vitest";
import { redact } from "../src/redact.js";

describe("redact", () => {
	it("leaves no part of a key that a shorter secret overlaps", () => {
		expect(
			redact("Invalid key: Bearer sk-config-key-0001 (tier 1)", [
				"1",
				"sk-config-key-0001",
			]),
		).toBe("Invalid key: Bearer [redacted] (tier [redacted])");
	});

	it("does not cut into a marker it wrote", () => {
		expect(redact("key e1 failed", ["e1", "e"])).toBe(
			"k[redacted]y [redacted] fail[redacted]d",
		);
	});

	it("skips an empty secret", () => {
		expect(redact("abc", ["", "b"])).toBe("a[redacted]c");
	});
});
