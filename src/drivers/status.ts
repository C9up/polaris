import {
	E_POLARIS_AUTHENTICATION,
	E_POLARIS_PROVIDER_REJECTED,
	E_POLARIS_PROVIDER_UNAVAILABLE,
	E_POLARIS_RATE_LIMITED,
} from "../errors.js";

/**
 * The polaris error for a provider's HTTP error status, the same for every
 * driver: 401 and 403 are the credentials, 429 the rate limit, 5xx (and
 * Groq's 498, out of capacity) the provider failing, any other status a
 * request the provider rejected.
 */
export function errorForStatus(
	provider: string,
	status: number,
	detail: string,
	cause?: unknown,
): Error {
	const args: [string, string] = [provider, detail];
	const options = cause === undefined ? undefined : { cause };
	if (status === 401 || status === 403) {
		return new E_POLARIS_AUTHENTICATION(args, options);
	}
	if (status === 429) return new E_POLARIS_RATE_LIMITED(args, options);
	if (status >= 500 || status === 498) {
		return new E_POLARIS_PROVIDER_UNAVAILABLE(args, options);
	}
	return new E_POLARIS_PROVIDER_REJECTED(args, options);
}
