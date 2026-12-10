import { E_POLARIS_PROVIDER_FAILED } from "./errors.js";

const REDACTED = "[redacted]";
/** How many values the scan visits before it assumes the worst. */
const MAX_VISITS = 2_000;
const MAX_DEPTH = 8;

/**
 * Replace every occurrence of each secret in `text`. Each run of characters
 * that any secret covers becomes one marker, read from the original text: a
 * short secret (a header's `1`) that overlaps a longer one cannot leave part
 * of it in clear, and no secret cuts into a marker already written.
 */
export function redact(text: string, secrets: readonly string[]): string {
	const covered = new Array<boolean>(text.length).fill(false);
	for (const secret of secrets) {
		if (secret === "") continue;
		for (
			let at = text.indexOf(secret);
			at !== -1;
			at = text.indexOf(secret, at + 1)
		) {
			covered.fill(true, at, at + secret.length);
		}
	}
	let out = "";
	for (let i = 0; i < text.length; i += 1) {
		if (!covered[i]) out += text[i];
		else if (i === 0 || !covered[i - 1]) out += REDACTED;
	}
	return out;
}

/**
 * Whether `value` holds one of `secrets` anywhere a logger or an error report
 * could reach: its message, stack, cause, own properties, nested objects,
 * arrays and `Headers`.
 *
 * A value too large or too deep to scan in full counts as holding one: the
 * error it came from is then replaced, which loses detail but leaks nothing.
 */
function holdsSecret(value: unknown, secrets: readonly string[]): boolean {
	const seen = new Set<object>();
	let visits = 0;

	const visit = (current: unknown, depth: number): boolean => {
		visits += 1;
		if (visits > MAX_VISITS || depth > MAX_DEPTH) return true;
		if (typeof current === "string") {
			return secrets.some((secret) => current.includes(secret));
		}
		if (typeof current !== "object" || current === null) return false;
		if (seen.has(current)) return false;
		seen.add(current);

		if (current instanceof Headers) {
			for (const [, header] of current) {
				if (visit(header, depth + 1)) return true;
			}
			return false;
		}
		if (current instanceof Error) {
			if (visit(current.message, depth + 1)) return true;
			if (visit(current.stack, depth + 1)) return true;
			if (visit(current.cause, depth + 1)) return true;
		}
		if (Array.isArray(current)) {
			return current.some((item) => visit(item, depth + 1));
		}
		for (const key of Object.keys(current)) {
			if (visit(Reflect.get(current, key), depth + 1)) return true;
		}
		return false;
	};

	return visit(value, 0);
}

/**
 * The error to raise for a failed call that was given `secrets`.
 *
 * An error that holds none of them is returned as it is. One that holds any is
 * replaced by `E_POLARIS_PROVIDER_FAILED` (or what `replace` builds), whose
 * message is the original one with the secrets taken out, and which keeps no
 * reference to the original.
 */
export function scrub(
	error: unknown,
	provider: string,
	secrets: readonly (string | undefined)[],
	replace: (provider: string, message: string) => Error = (name, message) =>
		new E_POLARIS_PROVIDER_FAILED([name, message]),
): unknown {
	const live = secrets.filter(
		(secret): secret is string => typeof secret === "string" && secret !== "",
	);
	if (live.length === 0 || !holdsSecret(error, live)) return error;
	const message = error instanceof Error ? error.message : String(error);
	return replace(provider, redact(message, live));
}
