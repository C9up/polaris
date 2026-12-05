/**
 * An MCP server over Streamable HTTP: each message is POSTed; the server
 * answers with JSON, with a server-sent event stream carrying the response
 * (and whatever it sends before it), or with 202 for a notification. A
 * session id the server gives at `initialize` goes with every later request.
 */

import { E_POLARIS_MCP } from "../errors.js";
import { serverSentData } from "../server-sent.js";
import type { Transport } from "../types.js";
import {
	type Channel,
	type ChannelEvents,
	isObject,
	type JsonObject,
} from "./rpc.js";

export interface HttpServer {
	readonly type: "http";
	/** The server's MCP endpoint. Put no secret in it: use `headers` or `token`. */
	readonly url: string | URL;
	/** Sent with every request (`x-api-key`...). The values are kept out of errors. */
	readonly headers?: Readonly<Record<string, string>>;
	/**
	 * An OAuth access token, sent as `Authorization: Bearer`. Asked once, and
	 * again when the server answers 401. Getting the token (the authorization
	 * flow, its refresh) is the application's: polaris only sends it. The
	 * values are kept out of errors.
	 */
	readonly token?: () => string | Promise<string>;
	/** The `fetch` to use. Default the global one. */
	readonly fetch?: Transport;
}

export interface HttpChannel extends Channel {
	/** The protocol version agreed on at `initialize`, sent with every later request. */
	negotiated(version: string): void;
	/** Listen for what the server sends on its own (a tool list that changed). */
	listen(onError: (error: unknown) => void): void;
}

/** How long `close()` waits for the server to end the session. */
const CLOSE_TIMEOUT_MS = 5_000;

export function openHttp(
	name: string,
	server: HttpServer,
	maxMessageBytes: number,
	secrets: Set<string>,
	events: ChannelEvents,
): HttpChannel {
	const url = new URL(server.url);
	const base: Transport = server.fetch ?? globalThis.fetch;
	const stop = new AbortController();
	let session: string | undefined;
	let version: string | undefined;
	let token: string | undefined;

	const fail = (problem: string): Error => new E_POLARIS_MCP([name, problem]);

	const bearer = async (fresh: boolean): Promise<string | undefined> => {
		if (server.token === undefined) return undefined;
		if (token === undefined || fresh) {
			const value = await server.token();
			if (typeof value !== "string" || value === "") {
				throw fail("`token` did not give a token");
			}
			secrets.add(value);
			token = value;
		}
		return token;
	};

	const headers = async (
		accept: string,
		fresh = false,
	): Promise<Record<string, string>> => {
		const auth = await bearer(fresh);
		return {
			...server.headers,
			accept,
			...(auth !== undefined ? { authorization: `Bearer ${auth}` } : {}),
			...(session !== undefined ? { "mcp-session-id": session } : {}),
			...(version !== undefined ? { "mcp-protocol-version": version } : {}),
		};
	};

	const fetchOnce = async (
		method: string,
		accept: string,
		body: string | undefined,
		signal: AbortSignal,
		fresh: boolean,
	): Promise<Response> => {
		let response: Response;
		try {
			response = await base(url, {
				method,
				headers: {
					...(await headers(accept, fresh)),
					...(body !== undefined ? { "content-type": "application/json" } : {}),
				},
				...(body !== undefined ? { body } : {}),
				redirect: "manual",
				signal,
			});
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			const detail = error instanceof Error ? error.message : String(error);
			throw fail(`it could not be reached: ${detail}`);
		}
		if (
			response.type === "opaqueredirect" ||
			(response.status >= 300 && response.status < 400)
		) {
			await response.body?.cancel().catch(() => undefined);
			throw fail(
				`it answered with a redirect (HTTP ${response.status}), which polaris does not follow`,
			);
		}
		return response;
	};

	/** A request, sent again once with a fresh token when the server answers 401. */
	const call = async (
		method: string,
		accept: string,
		body: string | undefined,
		signal: AbortSignal,
	): Promise<Response> => {
		const response = await fetchOnce(method, accept, body, signal, false);
		if (response.status !== 401 || server.token === undefined) return response;
		await response.body?.cancel().catch(() => undefined);
		return fetchOnce(method, accept, body, signal, true);
	};

	/** Hand the messages in `text` on; what was parsed, or `undefined` when it is not JSON. */
	const deliver = (text: string): unknown => {
		let message: unknown;
		try {
			message = JSON.parse(text);
		} catch {
			return undefined;
		}
		const all = Array.isArray(message) ? message : [message];
		for (const one of all) events.receive(one);
		return message;
	};

	const tooLong = (): Error =>
		fail(`it sent a message longer than ${maxMessageBytes} bytes`);

	return {
		async send(message: JsonObject, signal?: AbortSignal): Promise<void> {
			const own = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
			const response = await call(
				"POST",
				"application/json, text/event-stream",
				JSON.stringify(message),
				own,
			);
			if (response.status === 202 || response.status === 204) {
				await response.body?.cancel().catch(() => undefined);
				return;
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);
				if (response.status === 404 && session !== undefined) {
					throw fail("its session has ended (HTTP 404)");
				}
				if (response.status === 401 || response.status === 403) {
					throw fail(`it refused the credentials (HTTP ${response.status})`);
				}
				throw fail(`it answered HTTP ${response.status}`);
			}
			if (message.method === "initialize") {
				session = response.headers.get("mcp-session-id") ?? undefined;
			}

			const type = response.headers.get("content-type") ?? "";
			if (type.includes("text/event-stream") && response.body !== null) {
				// The stream ends with the response to this message: stop there.
				for await (const data of serverSentData(
					response.body,
					maxMessageBytes,
					tooLong,
				)) {
					const parsed = deliver(data);
					if (
						isObject(parsed) &&
						parsed.id === message.id &&
						!("method" in parsed)
					) {
						return;
					}
				}
				return;
			}
			if (type.includes("application/json")) {
				const text = await readText(response, maxMessageBytes, tooLong);
				if (deliver(text) === undefined) {
					throw fail("it answered with something not JSON");
				}
				return;
			}
			await response.body?.cancel().catch(() => undefined);
			throw fail(`it answered with an unexpected content type '${type}'`);
		},

		negotiated(agreed: string): void {
			version = agreed;
		},

		listen(onError: (error: unknown) => void): void {
			void (async () => {
				const response = await call(
					"GET",
					"text/event-stream",
					undefined,
					stop.signal,
				);
				// 405: the server offers no stream of its own.
				if (!response.ok || response.body === null) {
					await response.body?.cancel().catch(() => undefined);
					return;
				}
				for await (const data of serverSentData(
					response.body,
					maxMessageBytes,
					tooLong,
				)) {
					deliver(data);
				}
			})().catch((error: unknown) => {
				if (!stop.signal.aborted) onError(error);
			});
		},

		async close(): Promise<void> {
			if (stop.signal.aborted) return;
			stop.abort();
			if (session === undefined) return;
			const ending = await call(
				"DELETE",
				"application/json",
				undefined,
				AbortSignal.timeout(CLOSE_TIMEOUT_MS),
			).catch(() => undefined);
			await ending?.body?.cancel().catch(() => undefined);
		},
	};
}

/** The body as text, refused past `maxBytes`. */
async function readText(
	response: Response,
	maxBytes: number,
	tooLong: () => Error,
): Promise<string> {
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let seen = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			seen += value.byteLength;
			if (seen > maxBytes) throw tooLong();
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return Buffer.concat(chunks).toString("utf8");
}
