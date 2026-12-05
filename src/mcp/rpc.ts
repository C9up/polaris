/**
 * JSON-RPC 2.0 over one channel to an MCP server: requests with a timeout
 * and a signal, notifications both ways, and the few requests a server may
 * send a client that declares no capability (`ping` is answered, anything
 * else is "Method not found").
 */

import { E_POLARIS_MCP } from "../errors.js";

export type JsonObject = Record<string, unknown>;

/** A way to exchange JSON-RPC messages with one server. */
export interface Channel {
	/**
	 * Send one message. What the server sends back goes to
	 * {@link ChannelEvents.receive}. Rejects when it could not be sent.
	 */
	send(message: JsonObject, signal?: AbortSignal): Promise<void>;
	/** End the connection. Never rejects. */
	close(): Promise<void>;
}

export interface ChannelEvents {
	receive(message: unknown): void;
	/** The connection ended on its own; `error` says why. */
	closed(error: Error): void;
}

export interface RequestOptions {
	readonly timeout: number;
	readonly signal?: AbortSignal | undefined;
	/** Tell the server when the request is given up. Not for `initialize`. */
	readonly cancellable?: boolean;
}

interface Pending {
	readonly method: string;
	resolve(result: unknown): void;
	reject(error: unknown): void;
}

/** The longest server error message kept, in characters. */
const MAX_ERROR_MESSAGE = 500;

export function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class Session {
	readonly #name: string;
	readonly #channel: Channel;
	readonly #onNotification: (method: string, params: unknown) => void;
	readonly #pending = new Map<number, Pending>();
	#nextId = 1;
	#closed: Error | undefined;

	constructor(
		name: string,
		open: (events: ChannelEvents) => Channel,
		onNotification: (method: string, params: unknown) => void,
	) {
		this.#name = name;
		this.#onNotification = onNotification;
		this.#channel = open({
			receive: (message) => this.#receive(message),
			closed: (error) => this.#fail(error),
		});
	}

	/** Send a request and wait for its result. */
	request(
		method: string,
		params: JsonObject | undefined,
		options: RequestOptions,
	): Promise<unknown> {
		if (this.#closed !== undefined) return Promise.reject(this.#closed);
		const { signal, timeout, cancellable = true } = options;
		if (signal?.aborted) return Promise.reject(signal.reason);
		const id = this.#nextId++;

		return new Promise((resolve, reject) => {
			const cleanup = (): void => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.#pending.delete(id);
			};
			const giveUp = (reason: string): void => {
				if (!cancellable || this.#closed !== undefined) return;
				this.notify("notifications/cancelled", { requestId: id, reason });
			};
			const onAbort = (): void => {
				cleanup();
				giveUp("The request was cancelled.");
				reject(signal?.reason);
			};
			const timer = setTimeout(() => {
				cleanup();
				giveUp("The request timed out.");
				reject(
					new E_POLARIS_MCP([
						this.#name,
						`'${method}' did not finish within ${timeout} ms`,
					]),
				);
			}, timeout);
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#pending.set(id, {
				method,
				resolve: (result) => {
					cleanup();
					resolve(result);
				},
				reject: (error) => {
					cleanup();
					reject(error);
				},
			});
			this.#channel
				.send(
					{
						jsonrpc: "2.0",
						id,
						method,
						...(params !== undefined ? { params } : {}),
					},
					signal,
				)
				.catch((error: unknown) => this.#pending.get(id)?.reject(error));
		});
	}

	/** Send a notification; a failure to send it is ignored. */
	notify(method: string, params?: JsonObject): void {
		if (this.#closed !== undefined) return;
		this.#channel
			.send({
				jsonrpc: "2.0",
				method,
				...(params !== undefined ? { params } : {}),
			})
			.catch(() => undefined);
	}

	async close(): Promise<void> {
		if (this.#closed === undefined) {
			this.#fail(new E_POLARIS_MCP([this.#name, "the connection was closed"]));
		}
		await this.#channel.close();
	}

	#fail(error: Error): void {
		if (this.#closed !== undefined) return;
		this.#closed = error;
		for (const pending of [...this.#pending.values()]) pending.reject(error);
	}

	#receive(message: unknown): void {
		if (!isObject(message)) return;
		const { id, method } = message;
		if (typeof method === "string") {
			if (typeof id === "string" || typeof id === "number") {
				this.#answer(id, method);
			} else {
				this.#onNotification(method, message.params);
			}
			return;
		}
		if (typeof id !== "number") return;
		const pending = this.#pending.get(id);
		if (pending === undefined) return;
		if ("error" in message) {
			const error = message.error;
			const text =
				isObject(error) && typeof error.message === "string"
					? error.message.slice(0, MAX_ERROR_MESSAGE)
					: "no message";
			pending.reject(
				new E_POLARIS_MCP([
					this.#name,
					`'${pending.method}' was refused: ${text}`,
				]),
			);
		} else {
			pending.resolve(message.result);
		}
	}

	/** A request from the server. */
	#answer(id: string | number, method: string): void {
		if (this.#closed !== undefined) return;
		const reply =
			method === "ping"
				? { result: {} }
				: { error: { code: -32601, message: "Method not found" } };
		this.#channel.send({ jsonrpc: "2.0", id, ...reply }).catch(() => undefined);
	}
}
