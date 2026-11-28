import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		coverage: {
			provider: "v8",
			include: ["src/**"],
			exclude: ["src/**/*.d.ts"],
			reporter: ["text-summary", "json-summary"],
			// Set just under what the suite actually reaches, so the gate can
			// only be crossed downwards on purpose.
			thresholds: {
				lines: 97,
				statements: 94,
				branches: 93,
				functions: 92,
			},
		},
	},
});
