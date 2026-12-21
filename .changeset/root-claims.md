---
"causalog": minor
"@causalog/alchemy": minor
"@causalog/testing": minor
"create-causalog": patch
---

Each root claims only what it holds (API G7, #370).

- `causalog`: the root no longer exports `Access`. Nothing enforces an authorization policy yet, so `Access.Policy` and `Access.allowAll` are not public until the pipeline reads one (A05). A secret's keyed digest is `Actor.Digest`; a live secret is an Effect `S.Redacted`, which `Registry.define`, `revisePayload` and `Deployment.manifest` refuse.
- `causalog`'s declarations: a schema a namespace re-exports is a value in the published `.d.ts`, as it always was at run time. `Actor.Digest`, `Actor.Strength`, `Actor.Principals`, `Actor.Method`, `Actor.AuthenticationContext`, `Deployment.Manifest`, `Deployment.QueryManifest` and `Deployment.StoreManifest` were declared as types only, so `payload: { digest: Actor.Digest }` did not type-check against the package. The same holds for `@causalog/testing/internal`: `Report.Summary`, `Report.Coverage`, `Report.SummaryLine`, `Lock.Entry` and `Lock.LockFile` are values in its declarations, so `Schema.decodeUnknownSync(Report.Summary)` type-checks.
- `@causalog/alchemy`: the empty `./Testing` entry is gone; it returns when it exports something.
- `@causalog/testing`: the root imports no vitest. It exports `Verify`, `Story` and `expectDomainMap`, so a plain Node script can run `Verify.model`. A store author's suites move to `@causalog/testing/store`, names unchanged: `runConformance`, `runDifferential`, `differential`, `compare`, `DifferentialMismatch`, `everyCapability`, `noCapability`, `describeUnionPathAgreementContract` and the types `Capability`, `Capabilities`, `CapabilitiesOf`, `KnownGap`, `BugId`, `TodoId`, `ConformanceLayerFactory`, `ConformanceStore`, `ConformanceViewsFactory`, `DifferentialLayer`, `DifferentialOptions`. The library fixture (`libraryRegistry`, `LibraryRegistry`, `seedLibrary`, `MARY`, `BOOK`) moves there too. `testActor` is removed: use `Actor.test` from `causalog`. `vitest` and `@effect/vitest` are optional peers, needed only for `./store`. `@causalog/testing/laws` is renamed `@causalog/testing/internal` (not public API, as `causalog/internal`), and `Verify` no longer re-exports `Lock` and `Report`: import them from `@causalog/testing/internal`.

**Migrating:**

```text
import { runConformance, everyCapability, libraryRegistry } from "@causalog/testing"   →  "@causalog/testing/store"
import { History, StoreLaws } from "@causalog/testing/laws"                              →  "@causalog/testing/internal"
Verify.Lock / Verify.Report                                                              →  Lock / Report from "@causalog/testing/internal"
testActor(…)                                                                             →  Actor.test(…) from "causalog"
Access.Digest                                                                            →  Actor.Digest
```

`npx @causalog/api` runs the CLI once without installing it (`guide/cli.md`).
