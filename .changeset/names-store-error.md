---
"causalog": minor
---

`GraphStoreError` is now `StoreError` (#364, DX-7): the union of store errors `append` fails with, exported from `causalog/store`. The package description and README no longer name the old product.

**Migrating:** rename the type where you name it.

```ts
// Before
import type { GraphStoreError } from "causalog/store"
// After
import type { StoreError } from "causalog/store"
```
