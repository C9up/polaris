/**
 * Tell ream's `ContainerBindings` what `container.resolve('polaris.manager')`
 * returns. Loaded from the package barrel and from the provider, so an
 * application writes no `declare module` of its own for it.
 *
 * Type-only: ream stays an optional peer.
 */

import type {} from "@c9up/ream/types";
import type { PolarisService } from "./Polaris.js";

declare module "@c9up/ream/types" {
	interface ContainerBindings {
		/** The provider manager, bound by `PolarisProvider`. */
		"polaris.manager": PolarisService;
	}
}
