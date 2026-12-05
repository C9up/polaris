/**
 * The checks every provider's server tools share: what a request's `server`
 * must look like before a driver turns it into its own fields.
 */

import type { ChatRequest, EmbedRequest, ServerTools } from "./types.js";

const REDACTED = "[redacted]";

/** What is wrong with `server`, or undefined when nothing is. */
export function serverToolsProblem(server: ServerTools): string | undefined {
	if (server.container !== undefined && !isName(server.container)) {
		return "`server.container` must be a container id";
	}
	for (const skill of server.skills ?? []) {
		if (skill.source !== "anthropic" && skill.source !== "custom") {
			return "a server skill's `source` must be 'anthropic' or 'custom'";
		}
		if (!isName(skill.id)) return "a server skill needs an `id`";
		if (skill.version !== undefined && !isName(skill.version)) {
			return `server skill '${skill.id}' has an empty \`version\``;
		}
	}
	const names = new Set<string>();
	for (const mcp of server.mcpServers ?? []) {
		if (!isName(mcp.name)) return "an MCP server needs a `name`";
		if (names.has(mcp.name)) return `two MCP servers are named '${mcp.name}'`;
		names.add(mcp.name);
		if (!isHttps(mcp.url)) {
			return `MCP server '${mcp.name}' needs an https:// \`url\``;
		}
		if (mcp.tools !== undefined && !mcp.tools.every(isName)) {
			return `MCP server '${mcp.name}' lists a tool without a name`;
		}
	}
	return undefined;
}

/** The MCP tokens a request carries, to keep out of errors. */
export function serverSecrets(server: ServerTools | undefined): string[] {
	return (server?.mcpServers ?? []).flatMap((mcp) =>
		typeof mcp.authorizationToken === "string" ? [mcp.authorizationToken] : [],
	);
}

/** `request` with its MCP tokens replaced, for a log. */
export function withoutServerSecrets(
	request: ChatRequest | EmbedRequest,
): ChatRequest | EmbedRequest {
	if (!("messages" in request)) return request;
	const server = request.server;
	if (server?.mcpServers === undefined) return request;
	return {
		...request,
		server: {
			...server,
			mcpServers: server.mcpServers.map((mcp) =>
				mcp.authorizationToken === undefined
					? mcp
					: { ...mcp, authorizationToken: REDACTED },
			),
		},
	};
}

function isName(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function isHttps(url: unknown): boolean {
	if (typeof url !== "string") return false;
	try {
		return new URL(url).protocol === "https:";
	} catch {
		return false;
	}
}
