import { createResponse } from "../src/response.js";
import type {
	ChatRequest,
	ChatResponse,
	DriverDefaults,
	DriverFeatures,
	PolarisDriver,
} from "../src/types.js";

export interface DriverSpec {
	readonly provider?: string;
	readonly features?: Partial<DriverFeatures>;
	readonly defaults?: DriverDefaults;
	readonly chat?: PolarisDriver["chat"];
	readonly stream?: PolarisDriver["stream"];
	readonly embed?: PolarisDriver["embed"];
}

/** A driver whose methods the test writes; every feature on unless switched off. */
export function makeDriver(spec: DriverSpec = {}): PolarisDriver {
	const driver: PolarisDriver = {
		provider: spec.provider ?? "test",
		features: {
			tools: true,
			structuredOutput: true,
			images: true,
			...spec.features,
		},
		chat: spec.chat ?? (async () => reply("hello")),
	};
	if (spec.defaults) Object.assign(driver, { defaults: spec.defaults });
	if (spec.stream) Object.assign(driver, { stream: spec.stream });
	if (spec.embed) Object.assign(driver, { embed: spec.embed });
	return driver;
}

export function reply(text: string, provider = "test"): ChatResponse {
	return createResponse({
		id: "r1",
		provider,
		model: "test-model",
		content: [{ type: "text", text }],
		stopReason: "end",
	});
}

export function ask(text = "hi"): ChatRequest {
	return { messages: [{ role: "user", content: text }] };
}

/** A promise that rejects with the signal's reason when it aborts, and never resolves. */
export function waitForAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
}

/**
 * What a container stub hands back. `resolve<T>()` and `config.get<T>()`
 * answer whatever type the caller names, as the framework's do; nothing can
 * check that link at compile time, and this overload is the one place in the
 * tests that says so.
 */
export function asRequested<T>(value: unknown): T;
export function asRequested(value: unknown): unknown {
	return value;
}

/**
 * Everything a logger or an error report could show of `error`: its message,
 * its stack and its JSON serialization.
 */
export function exposed(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const stack: unknown = Reflect.get(Object(error), "stack");
	return [message, String(error), String(stack), JSON.stringify(error)].join(
		"\n",
	);
}

/** The error a promise rejects with. Fails the test when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}
