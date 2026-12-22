---
"@causalog/testing": minor
---

`Verify` is four checks and their sum (AE14, TE-1): `Verify.rules`, `Verify.underMerge`, `Verify.orderIndependent` and `Verify.stores(model, [layerTest…], options)`, each with `Verify.model`'s options and a report with `text` and `summary`, failing with `VerifyFailed`; `Verify.model` stays their sum, each line printed once. Named budgets (TE-2): `budget: Verify.budget.small | .default | .thorough` (or `"small"`, `"default"`, `"thorough"`), each group overridden by an option of its name. One seed (TE-3): `seed` (default 1) drives the walks, the replica schedules, the orders and the store laws, and a failing report ends with `replay: seed N, budget <name>`. The report starts with one line per `Model.make` warning. `stores` takes each store package's `layerTest` (TE-13), or `{ name, layer }` as before.

Breaking: the search's group is `search`, not `commands`, and its `budget` is `maxSequences`; `replicas.budget` is `replicas.maxBranches`. `replicas.seed`, `walks.seed`, `storeLaws.seed` and `orders.seed` are gone (a seed there is ignored): use `seed`. `VerifyFailed` is generic in its report (`VerifyFailed<ModelReport>` from `Verify.model`). `Verify.Store` is `{ name, layer }` or a `Verify.StoreLayer`. `Report.Report` gains `warnings` and `replay`.
