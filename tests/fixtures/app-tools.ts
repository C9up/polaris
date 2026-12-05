/**
 * An application's tools module, as `writeToolsManifest` and the worker load
 * it: a function, so the application can boot first.
 */

import { defineTool, ToolError } from "../../src/tools.js";

export const booted = { count: 0 };

export default async function tools() {
	booted.count++;
	return [
		defineTool<{ text: string }>({
			name: "echo",
			description: "Say it back",
			inputSchema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
			},
			run: ({ text }) => `echo: ${text}`,
		}),
		defineTool({
			name: "crash",
			description: "Throws an error that holds a secret",
			inputSchema: { type: "object" },
			run: () => {
				throw new Error("connect failed: password hunter2");
			},
		}),
		defineTool({
			name: "refuse",
			description: "Throws a ToolError",
			inputSchema: { type: "object" },
			run: () => {
				throw new ToolError("No such canton.");
			},
		}),
		defineTool({
			name: "slow",
			description: "Waits until cancelled",
			inputSchema: { type: "object" },
			run: (_input, { signal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				}),
		}),
	];
}
