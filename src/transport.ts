import {
	E_POLARIS_PROVIDER_REJECTED,
	E_POLARIS_RESPONSE_TOO_LARGE,
} from "./errors.js";
import type { Transport } from "./types.js";

/** Statuses whose response has no body by definition. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Wrap `base` so every request it sends carries `signal`, follows no redirect,
 * and reads no response body longer than `maxBytes`.
 *
 * A redirect is refused, never followed: on another origin, `fetch` would
 * drop `Authorization` but send every other header (`api-key`,
 * `x-goog-api-key`...) and, on a 307 or 308, the whole prompt again. The
 * provider is the configured origin and nothing else.
 *
 * The size is counted on the bytes as they arrive, not taken from
 * `Content-Length` alone: a compressed or chunked body announces nothing true
 * about what it will decode to. A declared length over the bound is refused
 * before reading anything.
 */
export function boundFetch(
	base: Transport,
	signal: AbortSignal,
	maxBytes: number,
	provider: string,
): Transport {
	return async (input, init) => {
		const own = init?.signal;
		const response = await base(input, {
			...init,
			redirect: "manual",
			signal: own ? AbortSignal.any([signal, own]) : signal,
		});

		// A browser answers a manual redirect with an opaque response, status 0.
		if (
			response.type === "opaqueredirect" ||
			(response.status >= 300 && response.status < 400)
		) {
			await response.body?.cancel().catch(() => undefined);
			throw new E_POLARIS_PROVIDER_REJECTED([
				provider,
				`it answered with a redirect (HTTP ${response.status}), which polaris does not follow`,
			]);
		}

		const declared = Number(response.headers.get("content-length"));
		if (Number.isFinite(declared) && declared > maxBytes) {
			await response.body?.cancel().catch(() => undefined);
			throw new E_POLARIS_RESPONSE_TOO_LARGE([maxBytes]);
		}
		if (response.body === null || NULL_BODY_STATUSES.has(response.status)) {
			return response;
		}

		let seen = 0;
		const limited = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					seen += chunk.byteLength;
					if (seen > maxBytes) {
						controller.error(new E_POLARIS_RESPONSE_TOO_LARGE([maxBytes]));
						return;
					}
					controller.enqueue(chunk);
				},
			}),
		);
		return new Response(limited, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
}

/**
 * Settle with `promise`, or reject with `signal.reason` as soon as `signal`
 * aborts — so a driver that ignores its signal still cannot outlive the
 * deadline.
 */
export function untilAborted<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		promise.catch(() => undefined);
		return Promise.reject(signal.reason);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
