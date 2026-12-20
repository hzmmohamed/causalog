/**
 * @causalog/testing: what a store needs to prove itself, and what an application's tests reuse.
 *
 * - {@link runConformance}: every contract case on one store, from its layer and its capability flags
 *   (fixed by the layer's type, `CapabilitiesOf`); a case needing a capability the store lacks is skipped.
 * - {@link runDifferential} / {@link differential}: random histories on the store and on the memory store,
 *   compared.
 * - The library fixture (`libraryRegistry`, `seedLibrary`).
 * - The laws, from `@causalog/testing/laws`.
 * - {@link Verify}: `Verify.model(model, options)`, every law over one model, with the report.
 * - {@link Story}: given a chain, when a command, then events or a refusal; every counterexample is printed as one.
 * - {@link expectDomainMap}: the domain lint as a test, against a baseline file it rewrites on request.
 *
 * The suite imports nothing Node-only, so it also runs where vitest runs in a Worker; `expectDomainMap` and
 * `Lock.check` import `node:fs` when they run.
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
	DifferentialMismatch,
	runDifferential,
	type DifferentialLayer,
	type DifferentialOptions,
} from "./differential.js"
export { expectDomainMap, type ExpectDomainMapOptions } from "./DomainBaseline.js"
export { BOOK, libraryRegistry, MARY, seedLibrary, type LibraryRegistry } from "./libraryRegistry.js"
export * as Story from "./Story.js"
export { testActor } from "./testActor.js"
export * as Verify from "./Verify.js"
