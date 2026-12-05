/**
 * `@c9up/polaris/mcp`: the tools of an MCP server, as polaris tools; and the
 * application's tools, offered to outside agents (`mcpEndpoint`, the
 * `tools.json` manifest and the worker of `ream mcp:serve`). Not loaded by
 * the rest of polaris.
 *
 *   const github = await connectMcp({
 *     name: 'github',
 *     server: { type: 'http', url: 'https://mcp.example.com/mcp', token: () => tokens.github() },
 *     allow: ['search_issues', 'get_issue'],
 *     prefix: 'github_',
 *   })
 *   const result = await polaris.run({ messages, tools: github.tools })
 *   await github.close()
 */

export {
	connectMcp,
	MCP_PROTOCOL_VERSIONS,
	McpClient,
	type McpOptions,
	type McpServerInfo,
	type SkippedTool,
} from "./client.js";
export {
	type EndpointRequest,
	type EndpointResponse,
	type McpEndpoint,
	type McpEndpointOptions,
	mcpEndpoint,
} from "./endpoint.js";
export {
	type HostedResult,
	loadTools,
	type OnHostedToolError,
} from "./host.js";
export type { HttpServer } from "./http.js";
export {
	type ToolsManifest,
	type ToolsManifestOptions,
	writeToolsManifest,
} from "./manifest.js";
export type { StdioServer } from "./stdio.js";
export {
	MAX_WORKER_LINE,
	runWorker,
	startWorker,
	WORKER_PROTOCOL,
	type WorkerOptions,
	type WorkerProcess,
} from "./worker.js";
