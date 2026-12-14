---
"@causalog/testing": minor
---

Replicas over the real sync path (V11). `Replicas` takes a `transport`: `"merge"` (in-memory merging, the default) or a `Replicas.Transport`; `SyncReplicas.transport()` of `@causalog/testing/sync` runs each replica as a device of one hub with admission on, every sync step a push from the device's worker and a fetch from the hub. An event the transport does not deliver (refused, quarantined, or lost by the hub) is **withheld**: the sync step lists it (`withheld`) and a replica lacking it says why. `Replicas.agree(model, ["merge", SyncReplicas.transport()], options)` runs `converge` and `classify` under both and fails with `Diverged` when they differ, `answers` holding each transport's reports. `Verify.model`'s `replicas.transport` passes the transport through.

```ts
import { Replicas } from "@causalog/testing/laws"
import { SyncReplicas } from "@causalog/testing/sync"

yield* Replicas.agree(Company, ["merge", SyncReplicas.transport()], { setup, schedules: 4 })
```
