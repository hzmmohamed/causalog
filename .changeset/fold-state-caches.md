---
"graph-eventstore": minor
"graph-eventstore-testing": minor
---

Fold-state caches at a frontier (Q06). `Queries.FoldCache` (new) is a port for fold states keyed by a query's fingerprint, fold and parameters; `Queries.FoldCache.memory({ capacity })` keeps them in process. With one in context, `Queries.run` reads only the sources' events after the cached frontier and advances the state; the answer is the same as without it. Every fold gains `incremental` (`{ empty, advance, answer }`): `exists`, `count` and `list` (kept sorted) always advance, and a `reduce` refolds from scratch when a new event sorts before the last one it folded. A frontier from another store instance drops the entry. Each cached run reports its outcome on its span (`foldCache.outcome`) and in `graph_eventstore_fold_cache_total`. The conformance suite gains the fold-cache contract, and `History.draftsOf` (new) gives a plan's events with their payloads drawn, for appending them in any grouping.
