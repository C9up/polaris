import { createServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import * as errors from "../src/errors.js";
import { boundFetch, untilAborted } from "../src/transport.js";
import type { Transport } from "../src/types.js";
import { rejection } from "./helpers.js";

/** A body sent in chunks, with no Content-Length. */
function chunked(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
}

describe("boundFetch", () => {
	it("passes the call's signal to every request, joined with the request's own", async () => {
		let received: AbortSignal | null | undefined;
		const base: Transport = async (_input, init) => {
			received = init?.signal;
			return new Response("ok");
		};
		const call = new AbortController();
		const own = new AbortController();
		await boundFetch(
			base,
			call.signal,
			100,
			"test",
		)("https://x.test", { signal: own.signal });

		expect(received?.aborted).toBe(false);
		own.abort();
		expect(received?.aborted).toBe(true);
	});

	it("refuses a declared length over the bound without reading the body", async () => {
		const cancel = vi.fn();
		const body = new ReadableStream({ cancel });
		const base: Transport = async () =>
			new Response(body, { headers: { "content-length": "1000" } });

		const error = await rejection(
			boundFetch(
				base,
				new AbortController().signal,
				100,
				"test",
			)("https://x.test"),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_RESPONSE_TOO_LARGE);
		expect(cancel).toHaveBeenCalled();
	});

	it("stops reading a body that grows past the bound", async () => {
		const base: Transport = async () =>
			new Response(chunked(["aaaa", "bbbb", "cccc"]));
		const response = await boundFetch(
			base,
			new AbortController().signal,
			10,
			"test",
		)("https://x.test");
		await expect(response.text()).rejects.toThrow(
			errors.E_POLARIS_RESPONSE_TOO_LARGE,
		);
	});

	it("passes a body within the bound through, with its status and headers", async () => {
		const base: Transport = async () =>
			new Response(chunked(['{"a":', "1}"]), {
				status: 201,
				headers: { "x-request-id": "r-1" },
			});
		const response = await boundFetch(
			base,
			new AbortController().signal,
			100,
			"test",
		)("https://x.test");
		expect(response.status).toBe(201);
		expect(response.headers.get("x-request-id")).toBe("r-1");
		expect(await response.json()).toEqual({ a: 1 });
	});

	it("hands a bodiless response back as it is", async () => {
		const original = new Response(null, { status: 204 });
		const response = await boundFetch(
			async () => original,
			new AbortController().signal,
			1,
			"test",
		)("https://x.test");
		expect(response).toBe(original);
	});

	it("asks the transport not to follow redirects", async () => {
		let redirect: RequestRedirect | undefined;
		const base: Transport = async (_input, init) => {
			redirect = init?.redirect;
			return new Response("ok");
		};
		await boundFetch(
			base,
			new AbortController().signal,
			100,
			"test",
		)("https://x.test", { redirect: "follow" });
		expect(redirect).toBe("manual");
	});

	it("refuses a redirect, never reaching the other origin with the headers and the prompt", async () => {
		const reached: string[] = [];
		const other = createServer((request, response) => {
			reached.push(String(request.headers["api-key"]));
			response.end("{}");
		});
		const configured = createServer((_request, response) => {
			response.writeHead(307, { location: `${origin(other)}/v1/chat` });
			response.end();
		});
		await listen(other);
		await listen(configured);
		try {
			const error = await rejection(
				boundFetch(
					fetch,
					new AbortController().signal,
					100,
					"test",
				)(`${origin(configured)}/v1/chat`, {
					method: "POST",
					headers: { "api-key": "SECRET-KEY-123" },
					body: "private prompt",
				}),
			);
			expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_REJECTED);
			expect(String(error)).toContain("HTTP 307");
			expect(reached).toEqual([]);
		} finally {
			other.close();
			configured.close();
		}
	});

	it("refuses an opaque redirect, what a browser hands back", async () => {
		const opaque = Response.error();
		Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
		const error = await rejection(
			boundFetch(
				async () => opaque,
				new AbortController().signal,
				100,
				"test",
			)("https://x.test"),
		);
		expect(error).toBeInstanceOf(errors.E_POLARIS_PROVIDER_REJECTED);
	});
});

function listen(server: Server): Promise<void> {
	return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function origin(server: Server): string {
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("the server is not listening on a port");
	}
	return `http://127.0.0.1:${address.port}`;
}

describe("untilAborted", () => {
	it("settles with the promise while the signal holds", async () => {
		await expect(
			untilAborted(Promise.resolve(7), new AbortController().signal),
		).resolves.toBe(7);
		const failure = new Error("failed");
		await expect(
			untilAborted(Promise.reject(failure), new AbortController().signal),
		).rejects.toBe(failure);
	});

	it("rejects with the signal's reason when it aborts first, or was aborted already", async () => {
		const controller = new AbortController();
		const pending = untilAborted(
			new Promise(() => undefined),
			controller.signal,
		);
		const reason = new Error("stop");
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		await expect(
			untilAborted(Promise.resolve(1), controller.signal),
		).rejects.toBe(reason);
	});
});
