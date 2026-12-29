---
"causalog": patch
"@causalog/sync": patch
---

An example on every function of `@causalog/sync`, and since when and how settled each of its names is (DX-2, X-6).

- **Every function of `@causalog/sync`, `@causalog/sync/device` and `@causalog/sync/hub` has an example** in its
  own comment, in Effect's layout (an `**Example**` line, then a `ts` block), and each example compiles. The
  module headers' examples compile too: the hub's (`Sync.layerHub`, `Admission`, `Quarantine`, `Receive`,
  `BackupSafe`) and `ReplicationStream`'s were fragments.
- **Every name says `@since 0.1.0` and `@experimental`:** the sync API may change in any release. In the core,
  the sync ports and the wire types that `@causalog/sync` re-exports (`SyncPorts.ts`, `EventChain.ts`) carry the
  same tags.

Comments only: no code or type changed.
