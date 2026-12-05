/**
 * A fake MCP server for the tests: the same engine answers over stdio (run
 * this file with node, its options as JSON in the first argument) and over
 * HTTP (a test hands its messages to `fakeMcp().handle`).
 */

import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export type Message = Record<string, unknown>;
export type Emit = (message: Message) => void;

export interface FakeMcpOptions {
	/** The version `initialize` answers with. Default the one asked for. */
	readonly protocolVersion?: string;
	/** Announce no tools capability. */
	readonly noTools?: boolean;
	readonly listChanged?: boolean;
	/** Tools per `tools/list` page. Default all at once. */
	readonly pageSize?: number;
	/** Write a line that is not JSON before anything else (stdio). */
	readonly noise?: boolean;
	/** Answer `initialize` with this many bytes and no line end (stdio). */
	readonly oversize?: number;
	/** Keep running when stdin ends (stdio). */
	readonly stubborn?: boolean;
	/** Answer `initialize` with an error that says this. */
	readonly refuse?: string;
}

interface FakeTool {
	readonly definition: Message;
	run(args: Message, emit: Emit): unknown;
}

const object = (properties: Message = {}, required: string[] = []) => ({
	type: "object",
	properties,
	...(required.length > 0 ? { required } : {}),
});

const text = (value: string) => ({ content: [{ type: "text", text: value }] });

export function fakeMcp(options: FakeMcpOptions = {}) {
	const waiting = new Map<string, (message: Message) => void>();
	let nextId = 1;
	const state = {
		received: [] as Message[],
		cancelled: [] as unknown[],
		initialized: false,
		calls: [] as string[],
	};
	const ask = (emit: Emit, method: string): Promise<Message> =>
		new Promise((resolve) => {
			const id = `srv-${nextId++}`;
			waiting.set(id, resolve);
			emit({ jsonrpc: "2.0", id, method });
		});

	const tools = new Map<string, FakeTool>();
	const add = (
		name: string,
		definition: Omit<Message, "name">,
		run: FakeTool["run"],
	) => tools.set(name, { definition: { name, ...definition }, run });

	add(
		"echo",
		{
			description: "Say it back",
			inputSchema: object({ text: { type: "string" } }, ["text"]),
		},
		(args) => text(`echo: ${String(args.text)}`),
	);
	add("add", { title: "Add two numbers", inputSchema: object() }, (args) => ({
		content: [],
		structuredContent: { sum: Number(args.a) + Number(args.b) },
	}));
	add(
		"picture",
		{ description: "Mixed content", inputSchema: object() },
		() => ({
			content: [
				{ type: "text", text: "here" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
				{ type: "audio", data: "aGVsbG8=", mimeType: "audio/wav" },
				{ type: "resource_link", uri: "file:///a.txt", name: "a" },
				{
					type: "resource",
					resource: { uri: "file:///b.txt", text: "inline" },
				},
				{
					type: "resource",
					resource: {
						uri: "file:///c.bin",
						mimeType: "application/zip",
						blob: "aGVsbG8=",
					},
				},
				{ type: "hologram" },
				"loose",
			],
		}),
	);
	add("fail", { description: "Fails", inputSchema: object() }, () => ({
		isError: true,
		content: [{ type: "text", text: "No such canton." }],
	}));
	add("fail_quietly", { description: "Fails", inputSchema: object() }, () => ({
		isError: true,
		content: [],
	}));
	add(
		"slow",
		{ description: "Never ends", inputSchema: object() },
		() => new Promise(() => undefined),
	);
	add(
		"big",
		{ description: "Large", inputSchema: object({ size: { type: "number" } }) },
		(args) => text("x".repeat(Number(args.size))),
	);
	add("env", { description: "Environment", inputSchema: object() }, () =>
		text(JSON.stringify(Object.keys(process.env).sort())),
	);
	add(
		"cancelled",
		{ description: "What was given up", inputSchema: object() },
		() => text(JSON.stringify(state.cancelled)),
	);
	add("exit", { description: "Leaves", inputSchema: object() }, () =>
		process.exit(3),
	);
	add("invalid", { description: "Bad result", inputSchema: object() }, () => ({
		content: "nope",
	}));
	add(
		"grow",
		{ description: "Adds a tool", inputSchema: object() },
		(_args, emit) => {
			add("extra", { description: "Added later", inputSchema: object() }, () =>
				text("extra ran"),
			);
			emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
			return text("grown");
		},
	);
	add(
		"shrink",
		{ description: "Drops echo", inputSchema: object() },
		(_args, emit) => {
			tools.delete("echo");
			emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
			return text("shrunk");
		},
	);
	add(
		"ask_back",
		{ description: "Asks the client", inputSchema: object() },
		async (_args, emit) => {
			const answers = await Promise.all([
				ask(emit, "ping"),
				ask(emit, "sampling/createMessage"),
			]);
			return text(
				JSON.stringify(answers.map((answer) => answer.result ?? answer.error)),
			);
		},
	);
	add("bad.name", { description: "A dot", inputSchema: object() }, () =>
		text(""),
	);
	add(
		"conditional",
		{
			description: "Uses if",
			inputSchema: { type: "object", if: { required: ["a"] } },
		},
		() => text(""),
	);
	tools.set("no_schema", {
		definition: { name: "no_schema" },
		run: () => text(""),
	});

	async function handle(message: Message, emit: Emit): Promise<void> {
		state.received.push(message);
		const { id, method } = message;
		const params = (message.params ?? {}) as Message;
		if (typeof method !== "string") {
			waiting.get(String(id))?.(message);
			return;
		}
		if (id === undefined) {
			if (method === "notifications/cancelled")
				state.cancelled.push(params.requestId);
			if (method === "notifications/initialized") state.initialized = true;
			return;
		}
		const reply = (result: unknown) => emit({ jsonrpc: "2.0", id, result });
		const error = (code: number, text: string) =>
			emit({ jsonrpc: "2.0", id, error: { code, message: text } });
		switch (method) {
			case "initialize": {
				if (options.refuse !== undefined) {
					error(-32600, options.refuse);
					return;
				}
				reply({
					protocolVersion: options.protocolVersion ?? params.protocolVersion,
					capabilities: options.noTools
						? {}
						: { tools: { listChanged: options.listChanged ?? true } },
					serverInfo: { name: "fake", version: "1.0" },
					instructions: "Use the tools.",
				});
				return;
			}
			case "tools/list": {
				const all = [...tools.values()].map((tool) => tool.definition);
				const size = options.pageSize ?? all.length;
				const start = Number(params.cursor ?? 0);
				const next = start + size;
				reply({
					tools: all.slice(start, next),
					...(next < all.length ? { nextCursor: String(next) } : {}),
				});
				return;
			}
			case "tools/call": {
				const name = String(params.name);
				state.calls.push(name);
				const tool = tools.get(name);
				if (tool === undefined) {
					error(-32602, `Unknown tool: ${name}`);
					return;
				}
				reply(await tool.run((params.arguments ?? {}) as Message, emit));
				return;
			}
			default:
				error(-32601, "Method not found");
		}
	}

	return { handle, state, tools };
}

const main = process.argv[1];
if (main !== undefined && import.meta.url === pathToFileURL(main).href) {
	const options = JSON.parse(process.argv[2] ?? "{}") as FakeMcpOptions;
	const server = fakeMcp(options);
	const emit: Emit = (message) => {
		process.stdout.write(`${JSON.stringify(message)}\n`);
	};
	if (options.noise) process.stdout.write("starting up\n");
	const lines = createInterface({ input: process.stdin });
	lines.on("line", (line) => {
		const message = JSON.parse(line) as Message;
		if (options.oversize !== undefined && message.method === "initialize") {
			process.stdout.write("x".repeat(options.oversize));
			return;
		}
		void server.handle(message, emit);
	});
	lines.on("close", () => {
		if (!options.stubborn) process.exit(0);
	});
}
