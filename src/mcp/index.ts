/**
 * `@c9up/polaris/mcp`: the tools of an MCP server, as polaris tools. Not
 * loaded by the rest of polaris.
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
export type { HttpServer } from "./http.js";
export type { StdioServer } from "./stdio.js";
