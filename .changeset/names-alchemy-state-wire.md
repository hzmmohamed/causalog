---
"@causalog/alchemy": minor
---

Names frozen into stack state and on the wire carry causalog (#364, AL-1, AL-3). The Alchemy resource types are `Causalog.Gate` and `Causalog.StoreSchema` (were `GraphEventStore.Gate` and `GraphEventStore.StoreSchema`), and a command's response carries its commit token in the `causalog-commit-token` header (was `graph-commit-token`; `commitTokenHeader` holds the new name). The documented import aliases are `Causalog` for `@causalog/alchemy` and `CausalogCloudflare` for `@causalog/alchemy/Cloudflare`.

**Migrating:** a stack deployed before this release has its gate and store schema recorded under the old types; destroy and redeploy them (or edit the state's `type` fields) before deploying with this version. A client that reads the commit token reads `causalog-commit-token`. Renaming your own `import * as Graph` is optional:

```ts
// Before
import * as Graph from "@causalog/alchemy"
const gate = yield* Graph.gate(Company)
// After
import * as Causalog from "@causalog/alchemy"
const gate = yield* Causalog.gate(Company)
```
