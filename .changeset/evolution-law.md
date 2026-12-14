---
"@causalog/testing": minor
---

The evolution law across two replicas (EV03, `docs/architecture/evolution.md` §2): a new entry, `@causalog/testing/sync`, with `SyncLaws.evolutionAcrossReplicas(before, after, { hub, device, persistent }, { device, hub })`. A device on registry revision n and a hub on n + 1 each write a generated history, sync both ways through `@causalog/sync` (the hub's `SyncServer` in process, the device's `drainPending` and `Replicator`), and both hold every event as written; the device keeps what it cannot decode (`UNKNOWN_TAG`, `NEWER_REVISION`) and decodes it once its storage is opened under n + 1; a tag n + 1 deprecates, written by the device under n, is accepted (rule 4). `@causalog/sync` is an optional peer: only the new entry imports it.
