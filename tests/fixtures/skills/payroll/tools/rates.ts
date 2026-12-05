/** The payroll skill's tools: a module of its tools/ folder. */
import { defineTool } from "../../../../../src/tools.js";

export default defineTool<{ canton: string }>({
	name: "social_rate",
	description: "The social contribution rate of a canton",
	inputSchema: {
		type: "object",
		properties: { canton: { type: "string" } },
		required: ["canton"],
	},
	run: ({ canton }) => `${canton}: 5.3%`,
});
