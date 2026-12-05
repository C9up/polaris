/**
 * The errors of polaris, one class per code. An application tests
 * `error.code` or `error instanceof errors.E_POLARIS_…`.
 */

import { createError } from "@c9up/flare";

/** `@c9up/polaris/services/main` was used before `PolarisProvider.boot()` ran. */
export const E_POLARIS_NOT_BOOTED = createError(
	"[polaris] used before PolarisProvider.boot() ran. Check that `@c9up/polaris/provider` is listed in your reamrc.ts providers.",
	"E_POLARIS_NOT_BOOTED",
);

/** The application has no `polaris` config. */
export const E_POLARIS_MISSING_CONFIG = createError(
	"[polaris] no `polaris` config was found. Add config/polaris.ts exporting defineConfig({ default, providers }).",
	"E_POLARIS_MISSING_CONFIG",
);

/** A config value or a call option is out of range. */
export const E_POLARIS_INVALID_CONFIG = createError<[string]>(
	"[polaris] invalid config: %s",
	"E_POLARIS_INVALID_CONFIG",
);

/** `use()` was called with no name and the config sets no `default`. */
export const E_POLARIS_NO_DEFAULT_PROVIDER = createError(
	"[polaris] use() was called without a provider name, and the config sets no `default`.",
	"E_POLARIS_NO_DEFAULT_PROVIDER",
);

/** `use(name)` names a provider the config does not declare. */
export const E_POLARIS_UNKNOWN_PROVIDER = createError<[string, string]>(
	"[polaris] the provider '%s' is not declared in config.providers. %s",
	"E_POLARIS_UNKNOWN_PROVIDER",
);

/** A request is malformed (no messages, a bad token limit…). */
export const E_POLARIS_INVALID_REQUEST = createError<[string]>(
	"[polaris] invalid request: %s",
	"E_POLARIS_INVALID_REQUEST",
);

/** The provider cannot serve what the request asks for. Nothing was sent. */
export const E_POLARIS_UNSUPPORTED = createError<[string, string]>(
	"[polaris] the provider '%s' does not support %s.",
	"E_POLARIS_UNSUPPORTED",
);

/** The call did not finish within its deadline. */
export const E_POLARIS_TIMEOUT = createError<[number]>(
	"[polaris] the provider call did not finish within %d ms.",
	"E_POLARIS_TIMEOUT",
);

/** The provider sent a body larger than `maxResponseBytes`. */
export const E_POLARIS_RESPONSE_TOO_LARGE = createError<[number]>(
	"[polaris] the provider's response is larger than %d bytes.",
	"E_POLARIS_RESPONSE_TOO_LARGE",
);

/** A structured answer did not match its schema, or could not be had. */
export const E_POLARIS_INVALID_OUTPUT = createError<[string, string]>(
	"[polaris] '%s' gave no valid answer: %s",
	"E_POLARIS_INVALID_OUTPUT",
);

/** A request would go past its own `maxCost`, or its scope's budget. Nothing was sent. */
export const E_POLARIS_BUDGET_EXCEEDED = createError<[string, string]>(
	"[polaris] the budget of %s (%s) does not cover this request.",
	"E_POLARIS_BUDGET_EXCEEDED",
	429,
);

/** A budget applies, but the price table has no price for the model. Nothing was sent. */
export const E_POLARIS_UNKNOWN_PRICE = createError<[string]>(
	"[polaris] a budget applies, but pricing has no price for the model '%s'.",
	"E_POLARIS_UNKNOWN_PRICE",
);

/** A tool run was still calling tools at its last allowed step. */
export const E_POLARIS_TOO_MANY_STEPS = createError<[number]>(
	"[polaris] the model was still calling tools after %d steps.",
	"E_POLARIS_TOO_MANY_STEPS",
);

/**
 * One reply called more tools than the run allows: none of its calls ran.
 * A model steered by what it read could otherwise fire a side-effecting tool
 * thousands of times at once.
 */
export const E_POLARIS_TOO_MANY_TOOL_CALLS = createError<[number, number]>(
	"[polaris] the model called %d tools in one reply, more than the %d allowed; none ran.",
	"E_POLARIS_TOO_MANY_TOOL_CALLS",
);

/** A stream ended without its final `done` event. */
export const E_POLARIS_STREAM_INCOMPLETE = createError<[string]>(
	"[polaris] the stream from '%s' ended before its final response.",
	"E_POLARIS_STREAM_INCOMPLETE",
);

/** A driver returned something that breaks the contract (wrong vector count…). */
export const E_POLARIS_INVALID_RESPONSE = createError<[string, string]>(
	"[polaris] the provider '%s' returned an invalid response: %s",
	"E_POLARIS_INVALID_RESPONSE",
);

/*
 * What a provider answered, once its driver's retries are spent. The HTTP
 * status is the one an application's exception handler sends on if the error
 * reaches it: the provider's own status (a 401 for a bad provider key) says
 * nothing true about the end user's request, so it is never passed through.
 */

/** The provider refused the key (401, 403). */
export const E_POLARIS_AUTHENTICATION = createError<[string, string]>(
	"[polaris] '%s' refused the credentials: %s",
	"E_POLARIS_AUTHENTICATION",
	502,
);

/** The provider is rate limiting this key (429), after the retries. */
export const E_POLARIS_RATE_LIMITED = createError<[string, string]>(
	"[polaris] '%s' is rate limiting: %s",
	"E_POLARIS_RATE_LIMITED",
	503,
);

/** The provider is overloaded or failing (5xx, 529), after the retries. */
export const E_POLARIS_PROVIDER_UNAVAILABLE = createError<[string, string]>(
	"[polaris] '%s' is unavailable: %s",
	"E_POLARIS_PROVIDER_UNAVAILABLE",
	503,
);

/** The provider rejected the request itself (400, 404, 413, 422…). */
export const E_POLARIS_PROVIDER_REJECTED = createError<[string, string]>(
	"[polaris] '%s' rejected the request: %s",
	"E_POLARIS_PROVIDER_REJECTED",
	502,
);

/** The provider could not be reached (DNS, connection, TLS), after the retries. */
export const E_POLARIS_PROVIDER_UNREACHABLE = createError<[string, string]>(
	"[polaris] '%s' could not be reached: %s",
	"E_POLARIS_PROVIDER_UNREACHABLE",
	502,
);

/** The test fake was asked for a reply it was not given. */
export const E_POLARIS_FAKE_NO_REPLY = createError(
	"[polaris] the fake has no reply left. Script one with fake.reply(), fake.replyJson(), fake.callTool() or fake.fail().",
	"E_POLARIS_FAKE_NO_REPLY",
);

/** An assertion of the test fake does not hold. */
export const E_POLARIS_ASSERTION_FAILED = createError<[string, string]>(
	"[polaris] fake.%s() failed: %s",
	"E_POLARIS_ASSERTION_FAILED",
);

/**
 * A provider call failed, and its error mentioned a key given for that call.
 * The message is the original one with the key replaced, and the original
 * error is not attached.
 */
export const E_POLARIS_PROVIDER_FAILED = createError<[string, string]>(
	"[polaris] the call to '%s' failed: %s",
	"E_POLARIS_PROVIDER_FAILED",
);

/**
 * An MCP server could not be started or reached, broke the protocol, or
 * answered with an error. Its connection's secrets (headers, token, the
 * environment given to a stdio server) are taken out of the message.
 */
export const E_POLARIS_MCP = createError<[string, string]>(
	"[polaris] the MCP server '%s' failed: %s",
	"E_POLARIS_MCP",
	502,
);

/**
 * A skill folder cannot be read: no `SKILL.md`, a frontmatter that misses
 * `name` or `description` or breaks their limits, a file over its size, a
 * tool module that exports no tools.
 */
export const E_POLARIS_INVALID_SKILL = createError<[string, string]>(
	"[polaris] the skill at '%s' cannot be used: %s",
	"E_POLARIS_INVALID_SKILL",
);

/**
 * The application's tool and skill catalog cannot be built or used: a tool
 * module that exports no tools, one name in two files, a manifest that is
 * missing, unreadable or out of date.
 */
export const E_POLARIS_INVALID_CATALOG = createError<[string]>(
	"[polaris] the tool catalog cannot be used: %s",
	"E_POLARIS_INVALID_CATALOG",
);
