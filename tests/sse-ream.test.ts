/**
 * streamTo() in a real ream application: a route answers with
 * `ctx.response.sse()`, ream's native server streams it, and a client that
 * leaves mid-reply cancels the provider request.
 */

import { connect } from "node:net";
import { Ignitor } from "@c9up/ream";
import { createHyperServerFactory } from "@c9up/ream/bootstrap";
import { TestClient } from "@c9up/ream/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Polaris } from "../src/Polaris.js";
import { makeDriver, reply, waitForAbort } from "./helpers.js";

let providerSignals: AbortSignal[] = [];

const polaris = new Polaris({
	default: "main",
	providers: {
		main: () =>
			makeDriver({
				async *stream(request, call) {
					providerSignals.push(call.signal);
					yield { type: "text", text: "Bon" };
					// The slow reply waits until it is cancelled.
					if (request.system === "slow") await waitForAbort(call.signal);
					yield { type: "text", text: "jour" };
					yield { type: "done", response: reply("Bonjour") };
				},
			}),
	},
});

let ignitor: Ignitor;
let port = 0;

beforeAll(async () => {
	ignitor = await new Ignitor({
		port: 0,
		gracefulShutdown: false,
		serverFactory: createHyperServerFactory(),
	})
		.routes((router) => {
			router.post("/chat", async ({ response }) => {
				const sse = await response.sse();
				// Not awaited: ream sends the response once the handler returned.
				void polaris.streamTo(sse, {
					messages: [{ role: "user", content: "hi" }],
				});
			});
			router.get("/slow", async ({ response }) => {
				const sse = await response.sse();
				void polaris.streamTo(sse, {
					system: "slow",
					messages: [{ role: "user", content: "hi" }],
				});
			});
		})
		.httpServer()
		.start();
	port = await ignitor.port();
});

afterAll(async () => {
	await ignitor.stop();
});

/** Read a raw HTTP/1.1 response until `marker` appears, then hang up. */
function readUntil(path: string, marker: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk.toString("utf8");
			if (received.includes(marker)) {
				socket.destroy();
				resolve(received);
			}
		});
		socket.on("error", reject);
		socket.write(`GET ${path} HTTP/1.1\r\nHost: app.test\r\n\r\n`);
	});
}

async function eventually(check: () => boolean, ms = 3_000): Promise<void> {
	const until = Date.now() + ms;
	while (!check()) {
		if (Date.now() > until) throw new Error("not true in time");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("streamTo in a ream route", () => {
	it("streams the reply as named events, then ends the response", async () => {
		const client = new TestClient(async () => ({
			port,
			close: () => undefined,
		}));
		await client.boot();
		const response = await client.post("/chat").send();
		const text = response.text();

		expect(response.status()).toBe(200);
		expect(response.headers()["content-type"]).toContain("text/event-stream");
		const events = [...text.matchAll(/^event: (\w+)$/gm)].map(
			(match) => match[1],
		);
		expect(events).toEqual(["text", "text", "done"]);
		expect(text).toContain('data: {"text":"Bon"}');
	});

	it("cancels the provider request when the client hangs up mid-reply", async () => {
		providerSignals = [];
		const received = await readUntil("/slow", "event: text");
		expect(received).toContain('"Bon"');
		await eventually(() => providerSignals[0]?.aborted === true);
	});
});
