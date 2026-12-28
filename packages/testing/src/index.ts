/**
 * @causalog/testing: what an application's tests reuse. It imports no vitest, so a plain Node script can run it.
 *
 * - {@link Verify}: `Verify.model(model, options)`, every law over one model, with the report.
 * - {@link Story}: given a chain, when a command, then events or a refusal; every counterexample is printed as one.
 * - {@link expectDomainMap}: the domain lint as a test, against a baseline file it rewrites on request.
 *
 * A store author's suites (`Conformance.suite`, `runDifferential`) and the library fixture are
 * `@causalog/testing/store`; the laws `Verify` composes are `@causalog/testing/internal`.
 *
 * `expectDomainMap` and `Verify.model`'s rule lock import `node:fs` when they run.
 */
export { expectDomainMap, type ExpectDomainMapOptions } from "./DomainBaseline.js"
export * as Story from "./Story.js"
export * as Verify from "./Verify.js"
