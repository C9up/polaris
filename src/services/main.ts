/**
 * The application's polaris manager, ready to import:
 *
 *   import polaris from '@c9up/polaris/services/main'
 *
 *   const reply = await polaris.use('claude').chat({ messages })
 *
 * Bound by `PolarisProvider.boot()`.
 */

import { E_POLARIS_NOT_BOOTED } from "../errors.js";
import type { PolarisService } from "../Polaris.js";

let instance: PolarisService | undefined;

/** @internal Bind the singleton (called by PolarisProvider). */
export function setPolaris(value: PolarisService): void {
	instance = value;
}

/** @internal Read the singleton, or `undefined` before boot. */
export function getPolaris(): PolarisService | undefined {
	return instance;
}

/**
 * @internal Release the singleton, so a stopped application leaves no manager
 * reachable here. The caller checks it still owns it: two applications share
 * this module in one process.
 */
export function clearPolaris(): void {
	instance = undefined;
}

// Never read through: every trap forwards to `instance`.
const target: PolarisService = Object.create(null);

const polaris: PolarisService = new Proxy(target, {
	get(_target, prop) {
		// A module loader reads `then` and a few symbols on what it imports,
		// before anyone uses it. Throwing there would crash the import itself.
		if (typeof prop === "symbol" || prop === "then") return undefined;
		if (!instance) throw new E_POLARIS_NOT_BOOTED();
		const value = Reflect.get(instance, prop, instance);
		return typeof value === "function" ? value.bind(instance) : value;
	},
});

export default polaris;
