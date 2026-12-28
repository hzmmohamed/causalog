/**
 * @causalog/testing/store: what a store author runs to prove a store, under vitest with `@effect/vitest`.
 *
 * - `Conformance.suite({ name, layer, capabilities, … })`: every contract case on one store, from its layer and
 *   its capability flags (fixed by the layer's type, `Conformance.CapabilitiesOf`); a case needing a capability
 *   the store lacks is skipped, and a case its `knownGaps` name by title runs as failing.
 * - {@link runDifferential} / {@link differential}: random histories on the store and on the memory store,
 *   compared; `differential` is the Effect, `runDifferential` registers it as a test.
 * - The library fixture (`libraryRegistry`, `seedLibrary`, `MARY`, `BOOK`) the suites append.
 *
 * This entry registers vitest suites, so it imports `vitest` and `@effect/vitest`; the root entry
 * (`@causalog/testing`) imports neither. The suite imports nothing Node-only, so it also runs where vitest runs in
 * a Worker.
 */
export * as Conformance from "./conformance/Conformance.js"
// The capability types, also `Conformance.Capabilities`, `Conformance.CapabilitiesOf` and `Conformance.Capability`.
export type { Capabilities, CapabilitiesOf, Capability } from "./conformance/capabilities.js"
export {
	describeUnionPathAgreementContract,
	type ConformanceLayerFactory,
	type ConformanceStore,
	type ConformanceViewsFactory,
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
