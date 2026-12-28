---
"causalog": minor
"@causalog/testing": minor
"@causalog/api": patch
"create-causalog": patch
---

The registry's evolution methods take `define`'s shapes, every finding carries its message, and a store author's
suite takes one options object (RG-2, RG-4, TE-4, TE-8, TE-10).

- **`revisePayload` takes plain fields**, as `define` does: `revisePayload(tag, { payload: { title: S.String,
  pages: S.Int }, upcast })`. A schema in their place (`S.Struct({ … })`) is refused with
  `Registry.RegistryInvalid`, naming the tag. The new shapes describe a registry exactly as the old ones did, so
  no fingerprint moves.
- **`addBacklink` takes the backlink as `define` writes it**, one a call, and its requirement as an option:
  `addBacklink(tag, { key: "Target" }, { requiredFrom: "now" })` for a backlink required of events written from
  now on, `addBacklink(tag, { key: "Target" }, { migrate })` for one old events get from `migrate`, required, and
  `addBacklink(tag, { key: Registry.optional("Target") }, { migrate })` for an optional one. A list of tags is a
  union, as in `define`. The old `{ key, target, required, migrate }` object, two keys in one call, and an optional
  target required from now are refused with `Registry.RegistryInvalid`; the type refuses them too.
- **`Registry.evolution` is `Registry.incompatibilities`**, named for what it returns, and each side is a registry
  or its description: `Registry.incompatibilities(deployed, registry)`.
- **One finding shape, `Registry.Finding`** (`{ _tag, message }`): `Registry.Incompatibility`,
  `Registry.RegistryWarning`, `Model.ModelProblem`, `Model.ModelWarning`, `DomainLint.DomainFinding` and
  `Deployment.Finding` each extend it. `Model.ModelProblem` and each `Deployment.Finding` gain `message`, the text
  `ModelInvalid.message` and `Deployment.describeFinding` already wrote; `describeFinding` stays.
- **`@causalog/testing`: `probeSetup` is `footprintSetup`** in `Verify.model`'s options and `Rules.CheckOptions`:
  the store command footprints are probed over. The report's line and the lint's text name it.
- **`@causalog/testing/store`: `Conformance.suite({ name, layer, capabilities, knownGaps, views, live, reopen })`**
  replaces `runConformance(name, layer, capabilities, knownBugs, views, options)`. A known gap names a case by its
  full title, with why: `knownGaps: [{ case: "…", because: "…" }]`; the case runs as failing, and a gap naming no
  case is an error. `everyCapability` and `noCapability` are in the `Conformance` namespace, with the types a suite call names
  (`Conformance.Options`, `Conformance.Capabilities`, `Conformance.CapabilitiesOf`, `Conformance.Capability`; the
  three capability types stay loose too); the bug and todo id types are gone.
- **`differential` is an Effect**, `Effect<void, StoreDifferedFromMemory, R>`, failing with the smallest history
  the store differs on (it returned a Promise). The store layer's requirements come from its context;
  `runDifferential` still builds them from `outside`.
- **`@causalog/api`**: the CLI's `verify` takes `footprintSetup`. **`create-causalog`**: the template's model passes
  `footprintSetup`.

Migration:

| Before | After |
|---|---|
| `revisePayload(tag, { payload: S.Struct({ … }), upcast })` | `revisePayload(tag, { payload: { … }, upcast })` |
| `addBacklink(tag, { key: "k", target: "T", required: "from-now" })` | `addBacklink(tag, { k: "T" }, { requiredFrom: "now" })` |
| `addBacklink(tag, { key: "k", target: "T", required: true, migrate })` | `addBacklink(tag, { k: "T" }, { migrate })` |
| `addBacklink(tag, { key: "k", target: "T", migrate })` (`required: false`) | `addBacklink(tag, { k: Registry.optional("T") }, { migrate })` |
| `Registry.evolution(Registry.describe(a), Registry.describe(b))` | `Registry.incompatibilities(a, b)` (registries or descriptions) |
| `Verify.model(model, { probeSetup })`, `Rules.lint(model, { probeSetup })` | `{ footprintSetup }` |
| `runConformance(name, layer, caps, knownBugs, views, { live, reopen })` | `Conformance.suite({ name, layer, capabilities: caps, knownGaps, views, live, reopen })` |
| `knownBugs: ["B20"]` | one `knownGaps` entry per case the bug marked, each `{ case: "<the case's full title>", because: "B20" }` (one old id can cover several cases: `B20` marked 4, `T23` 3). A gap naming a case this store skips is now an error at collection, like a gap naming no case |
| `everyCapability`, `noCapability` | `Conformance.everyCapability`, `Conformance.noCapability` |
| `BugId`, `TodoId`, `KnownGap` | removed (a gap's `because` is free text) |
| `ConformanceStore.knownBugs` | removed (`Conformance.suite`'s `knownGaps`) |
| `await differential(layer, options)` | `yield* differential(layer, options)` (an Effect) |
| `differential(layer, { outside })` with a layer that has requirements | `differential(layer, options).pipe(Effect.provide(outside))`: `differential` takes the layer's requirements from its context and ignores `outside` (`runDifferential` still reads it) |
| a `Deployment.Finding` or `Model.ModelProblem` built by hand, or compared with `toEqual` | add its `message`, the text `Deployment.describeFinding` and `ModelInvalid.message` write |
