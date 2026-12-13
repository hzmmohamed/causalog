---
"@causalog/postgres": patch
---

A query migrates its events' added backlinks (`EventRegistry.addBacklink`) in fixed groups of 16, so each group's side-table reads are one statement: a read of `n` migrated events makes `ceil(n / 16)` side-table reads every time. Before, a sliding window of 16 refilled its slots one by one, and how many reads shared a statement depended on timing.
