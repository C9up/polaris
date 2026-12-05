/** A module that exports two tools under one name. */
import { defineTool } from "../../src/tools.js";

const one = () =>
	defineTool({
		name: "same",
		description: "Twice",
		inputSchema: { type: "object" },
		run: () => "",
	});

export const tools = [one(), one()];
