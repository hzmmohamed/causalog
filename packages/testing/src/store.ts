/**
 * @causalog/testing/store: what a store author runs to prove a store, under vitest with `@effect/vitest`.
 *
 * - {@link runConformance}: every contract case on one store, from its layer and its capability flags
 *   (fixed by the layer's type, `CapabilitiesOf`); a case needing a capability the store lacks is skipped.
 * - {@link runDifferential} / {@link differential}: random histories on the store and on the memory store,
 *   compared.
 * - The library fixture (`libraryRegistry`, `seedLibrary`, `MARY`, `BOOK`) the suites append.
 *
 * This entry registers vitest suites, so it imports `vitest` and `@effect/vitest`; the root entry
 * (`@causalog/testing`) imports neither. The suite imports nothing Node-only, so it also runs where vitest runs in
 * a Worker.
 */
export {
	describeUnionPathAgreementContract,
	everyCapability,
	noCapability,
	runConformance,
	type BugId,
	type Capabilities,
	type CapabilitiesOf,
	type Capability,
	type ConformanceLayerFactory,
	type ConformanceStore,
	type ConformanceViewsFactory,
	type KnownGap,
	type TodoId,
} from "./conformance/index.js"
export {
	compare,
	differential,
	StoreDifferedFromMemory,
	runDifferential,
	type DifferentialLayer,
	type DifferentialOptions,
} from "./differential.js"
export { BOOK, libraryRegistry, MARY, seedLibrary, type LibraryRegistry } from "./libraryRegistry.js"
