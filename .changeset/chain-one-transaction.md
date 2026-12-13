---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/sync": patch
"@causalog/testing": minor
---

A replicated chain is stored in one transaction (SC01). `SyncInbox` gains `insertReplicatedEvents(events)` on every store: the checks of `insertReplicatedEvent` run on each event in order, an event's parents being the chain's earlier events or stored ones (read in one lookup); the first event that fails them fails the call with its refusal and nothing of the chain is stored. `insertReplicatedEvent` is the one-event form. On Postgres a 500-event chain is one advisory lock, one parents read, one multi-row insert and one commit (66–115 times the per-event rate measured on Postgres 16 and 17). The hub's `persistChain` calls it once per chain, in slices of at most 500 events, so a chain the store refuses no longer leaves a stored prefix. A host's own `SyncInbox` implementation must add the member. The conformance suite's replication contract covers it.
