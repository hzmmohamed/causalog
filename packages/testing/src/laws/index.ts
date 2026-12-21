/**
 * @causalog/testing/internal: the laws `Verify.model` composes, checked over generated histories. Not public API:
 * no semver promise covers this entry, it may change in any release, as the core's `causalog/internal` may. A store
 * package's own law tests and the repository's examples import it; an application's tests use `Verify` and `Story`
 * from `@causalog/testing`.
 *
 * - `History`: random history plans of a registry, realised as chains (payloads from `Arbitrary.schema`).
 * - `Orders`: the arrival orders of a plan (linear extensions, samples, adversarial ones, batchings).
 * - `OrderIndependence`: a fold's answer does not depend on the arrival order.
 * - `Explore`: every sequence of commands up to a depth, on fresh memory stores.
 * - `Rules`: a model's rules over the explorer's histories.
 * - `Replicas`: replicas of the memory store exchanging events; rules under merge.
 * - `StoreLaws`: idempotence, order, missing parents, filters, convergence, positions and evolution on a
 *   store layer.
 * - `Rewrite`: a history rewritten by a transform verifies on its copy for queries that do not read the change,
 *   and catches one that does.
 * - `Report`: the model report's sections and its machine-readable summary (`Verify.model`).
 * - `Lock`: the rule lock: each rule's name, kind, footprint, merge class and source, compared with a lock file.
 * - `Shrink`: a rule's counterexample made smaller: commands dropped with their dependents, staleness, payloads.
 */
export * as Explore from "./Explore.js"
export * as History from "./History.js"
export * as Lock from "./Lock.js"
export * as OrderIndependence from "./OrderIndependence.js"
export * as Orders from "./Orders.js"
export * as Replicas from "./Replicas.js"
export * as Report from "./Report.js"
export * as Rewrite from "./Rewrite.js"
export * as Rules from "./Rules.js"
export * as Shrink from "./Shrink.js"
export * as StoreLaws from "./StoreLaws.js"
