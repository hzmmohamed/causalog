---
"@causalog/alchemy": minor
---

Names frozen into stack state and on the wire carry causalog (#364, AL-1, AL-3). The Alchemy resource types are `Causalog.Gate` and `Causalog.StoreSchema` (were `GraphEventStore.Gate` and `GraphEventStore.StoreSchema`), and a command's response carries its commit token in the `causalog-commit-token` header (was `graph-commit-token`; `commitTokenHeader` holds the new name). The documented import aliases are `Causalog` for `@causalog/alchemy` and `CausalogCloudflare` for `@causalog/alchemy/Cloudflare`.

**Migrating:** nothing to do for stack state. Alchemy keys state by resource id, so the first deploy with this version adopts a gate or store schema recorded under the old type: it plans `noop` and rewrites the row's `resourceType` to the new one, and the gate still checks the new registry against the one recorded there. **Never destroy the gate to migrate:** its state is the record of the deployed registry, and without it the next deploy's registry-evolution check has nothing to compare against. (The rule lock compares the model with the lock file, not with the gate's state, so it is unaffected.) A client that reads the commit token reads `causalog-commit-token`. Renaming your own import alias is optional:

```ts
// Before
import * as Graph from "@causalog/alchemy"
const gate = yield* Graph.gate(Company)
// After
import * as Causalog from "@causalog/alchemy"
const gate = yield* Causalog.gate(Company)
```
