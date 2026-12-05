/**
 * The application's tool and skill catalog, ready to import:
 *
 *   import catalog from '@c9up/polaris/services/catalog'
 *
 *   await polaris.run({ messages, tools: await catalog.tools(['canton_rate']) })
 *
 * Read from `polaris.json` by `PolarisProvider.boot()`.
 */

import type { Catalog } from "../catalog/catalog.js";
import { E_POLARIS_NOT_BOOTED } from "../errors.js";

let instance: Catalog | undefined;

/** @internal Bind the catalog (called by PolarisProvider). */
export function setCatalog(value: Catalog): void {
	instance = value;
}

/** @internal Read the catalog, or `undefined` before boot. */
export function getCatalog(): Catalog | undefined {
	return instance;
}

/** @internal Release the catalog; the caller checks it still owns it. */
export function clearCatalog(): void {
	instance = undefined;
}

// Never read through: every trap forwards to `instance`.
const target: Catalog = Object.create(null);

const catalog: Catalog = new Proxy(target, {
	get(_target, prop) {
		if (typeof prop === "symbol" || prop === "then") return undefined;
		if (!instance) throw new E_POLARIS_NOT_BOOTED();
		const value = Reflect.get(instance, prop, instance);
		return typeof value === "function" ? value.bind(instance) : value;
	},
});

export default catalog;
