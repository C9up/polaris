/**
 * PolarisProvider: binds the provider manager built from `config/polaris.ts`.
 *
 *   register() binds `polaris.manager`, built on first resolve, unless the
 *              application bound its own first.
 *   boot()     builds it and publishes it to `@c9up/polaris/services/main`;
 *              a missing or invalid config fails the boot here.
 *   shutdown() releases the published manager, if it is still this one.
 *
 * Typed against the slice of ream's `AppContext` it uses rather than importing
 * it, so ream stays an optional peer.
 */

import "./augmentations.js";
import { E_POLARIS_MISSING_CONFIG } from "./errors.js";
import {
	type DeclaredProviders,
	Polaris,
	type PolarisService,
} from "./Polaris.js";
import { clearPolaris, getPolaris, setPolaris } from "./services/main.js";
import type { PolarisConfig } from "./types.js";

const TOKEN = "polaris.manager";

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
}

export default class PolarisProvider {
	readonly #app: PolarisAppContext;
	#owned: PolarisService | undefined;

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
	}

	async shutdown(): Promise<void> {
		if (this.#owned !== undefined && getPolaris() === this.#owned) {
			clearPolaris();
		}
		this.#owned = undefined;
	}
}
