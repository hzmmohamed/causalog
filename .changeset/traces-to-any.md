---
"causalog": minor
"@causalog/sqlite": patch
"@causalog/postgres": patch
"@causalog/kv": patch
---

The "any of" lineage leaf (A08). A filter `Filter.tag` made narrows with `.tracesToAny(ids, { via } | { anyRole })`: the events that trace to at least one of the ids, through the path given (`tracesTo` with several ids still means all of them). It is built as `Filter.or` of one `tracesTo` leaf per id (contract rule 3), so the memory, SQLite, key-value and Postgres stores read it as they read that `or` (on Postgres, an `OR` of probes of the lineage index), and a context read through it conflicts with an append under one of its ids, not under another (one conflict key per id). It composes with the other narrowings; no ids select no event; a template's parameter is refused (write such sources as a function of the parameters).
