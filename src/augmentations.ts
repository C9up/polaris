/**
 * Tell ream's `ContainerBindings` what `container.resolve('polaris.manager')`
 * and `container.resolve('polaris.catalog')` return. Loaded from the package barrel and from the provider, so an
 * application writes no `declare module` of its own for it.
 *
 * Type-only: ream stays an optional peer.
 */

import type {} from "@c9up/ream/types";
import type { Catalog } from "./catalog/catalog.js";
import type { PolarisService } from "./Polaris.js";

declare module "@c9up/ream/types" {
	interface ContainerBindings {
		/** The provider manager, bound by `PolarisProvider`. */
		"polaris.manager": PolarisService;
		/** The tool and skill catalog, read from `polaris.json` by `PolarisProvider`. */
		"polaris.catalog": Catalog;
	}
}
