---
"@causalog/api": patch
---

`causalog inspect --verify` refuses a `verify` export with keys `Verify.model` does not take (#456), at the top level, in a group (`search`, `replicas`, `walks`, `orders`, `storeLaws`, `allow`, `require`, `lock`) or in an entry of `queries` or `inputs`, instead of dropping them: it exits 1 and names each one. The keys from before `Verify`'s budgets name their replacement: `commands` (use `search`; its `budget` is now `maxSequences`), `replicas.budget` (use `replicas.maxBranches`) and any group's `seed` (use the top-level `seed`).
