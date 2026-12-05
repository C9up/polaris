/**
 * PolarisProvider: binds the provider manager built from `config/polaris.ts`.
 *
 *   register() binds `polaris.manager`, built on first resolve, unless the
 *              application bound its own first.
 *   boot()     builds it and publishes it to `@c9up/polaris/services/main`;
 *              a missing or invalid config fails the boot here. Reads the
 *              tool catalog (`polaris.json`, written by `ream polaris:index`),
 *              binds it as `polaris.catalog` and publishes it to
 *              `@c9up/polaris/services/catalog`.
 *   shutdown() releases what it published, if it is still its own.
 *
 * Typed against the slice of ream's `AppContext` it uses rather than importing
 * it, so ream stays an optional peer.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "./augmentations.js";
import { Catalog } from "./catalog/catalog.js";
import { DEFAULT_MANIFEST } from "./catalog/discover.js";
import { E_POLARIS_MISSING_CONFIG } from "./errors.js";
import {
	type DeclaredProviders,
	Polaris,
	type PolarisService,
} from "./Polaris.js";
import { clearCatalog, getCatalog, setCatalog } from "./services/catalog.js";
import { clearPolaris, getPolaris, setPolaris } from "./services/main.js";
import type { PolarisConfig } from "./types.js";

const TOKEN = "polaris.manager";
const CATALOG_TOKEN = "polaris.catalog";

interface ContainerLike {
	singleton(token: string | symbol, factory: () => unknown): void;
	/** Async, as in ream: a factory may be async. */
	resolve<T = unknown>(token: string | symbol): Promise<T>;
	has?(token: string | symbol): boolean;
}

interface ConfigStoreLike {
	get<T = unknown>(key: string): T | undefined;
}

export interface PolarisAppContext {
	container: ContainerLike;
	config: ConfigStoreLike;
	/** The application's root; the manifest's path is resolved from it. */
	appRoot?: URL | undefined;
}

export default class PolarisProvider {
	readonly #app: PolarisAppContext;
	#owned: PolarisService | undefined;
	#ownedCatalog: Catalog | undefined;

	constructor(app: PolarisAppContext) {
		this.#app = app;
	}

	register(): void {
		const container = this.#app.container;
		if (container.has?.(TOKEN)) return;
		container.singleton(TOKEN, () => {
			const config =
				this.#app.config.get<PolarisConfig<DeclaredProviders>>("polaris");
			if (config === undefined) throw new E_POLARIS_MISSING_CONFIG();
			return new Polaris(config);
		});
	}

	async boot(): Promise<void> {
		const manager = await this.#app.container.resolve<PolarisService>(TOKEN);
		this.#owned = manager;
		setPolaris(manager);

		const config = this.#app.config.get<{ catalog?: unknown }>("polaris");
		const options = config?.catalog;
		if (options === false) return;
		const manifest =
			typeof options === "object" &&
			options !== null &&
			"manifest" in options &&
			typeof options.manifest === "string"
				? options.manifest
				: DEFAULT_MANIFEST;
		const root =
			this.#app.appRoot === undefined
				? process.cwd()
				: fileURLToPath(this.#app.appRoot);
		const catalog = await Catalog.read(resolve(root, manifest));
		this.#ownedCatalog = catalog;
		this.#app.container.singleton(CATALOG_TOKEN, () => catalog);
		setCatalog(catalog);
	}

	async shutdown(): Promise<void> {
		if (this.#owned !== undefined && getPolaris() === this.#owned) {
			clearPolaris();
		}
		this.#owned = undefined;
		if (
			this.#ownedCatalog !== undefined &&
			getCatalog() === this.#ownedCatalog
		) {
			clearCatalog();
		}
		this.#ownedCatalog = undefined;
	}
}
