/** A module whose export is a function returning the tools. */
import { defineTool } from "../../../../../src/tools.js";

export const tools = async () => [
	defineTool({
		name: "withholding_tax",
		description: "The withholding tax of a salary",
		inputSchema: { type: "object" },
		run: () => "12%",
	}),
];
