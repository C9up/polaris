/**
 * `@c9up/polaris/catalog`: the application's tools and skills, found by
 * convention in the folders `config/polaris.ts` names, listed at build in
 * `polaris.json`, and given to a run by name.
 */

export { Catalog } from "./catalog.js";
export {
	type CatalogConfig,
	type CatalogManifest,
	type CatalogSkill,
	type CatalogTool,
	DEFAULT_MANIFEST,
	DEFAULT_SKILL_PATTERNS,
	DEFAULT_TOOL_PATTERNS,
	type IndexCatalogOptions,
	indexCatalog,
	writeCatalog,
} from "./discover.js";
