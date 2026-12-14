---
"causalog": minor
"@causalog/sync": minor
"@causalog/testing": minor
---

Actor-marked backlinks and authoring classes (I05, DR-27, DR-E). `Registry.define` takes, per event, `authoring: "device" | "hub"` (default `"hub"`: only the hub writes the tag) and `actor` as a list of backlink keys (each filled from the actor's `account`) or as keys by principal kind (`{ openedBy: "account", onBehalfOf: "person" }`; at most one per kind). The command pipeline fills each actor backlink from the running `Actor`'s principal: a handler's chain does not type it, `Command.record` leaves it out of its input, and a value that is not the actor's (or a required one the actor cannot fill) dies with `ActorBacklinkMismatch`. New: `Registry.actorBacklinks(registry)` (for a policy), `Registry.lint(registry)` (warns on an actor backlink of an observation), `DraftEventChain.create(registry, { principals })`. `Registry.describe` names `authoring` only when it is `"device"`, so a registry that never says `"device"` keeps its fingerprint.

The hub refuses, per chain, `AuthoringClassRefused` (a `"hub"` tag in a device's submission) and `AuthorMismatch` (an actor backlink that is not the authenticated caller), both final admission errors. The sync protocol is version 6 (window `[5, 6]`): version 4 devices are refused with `ProtocolTooOld`, and a version 5 device gets either refusal as a final `SyncPersistenceError`. `SyncServer`'s `processChain` and `processBatch` take the caller (`{ actor }`). The library fixtures of `@causalog/testing` declare their tags `authoring: "device"`.

**Migrating:** mark every tag a device submits to a hub `authoring: "device"`, or the hub refuses it:

```ts
Registry.define({
  Shipping: {
    PackageScanned: { payload: { at: S.String }, backlinks: { shift: "ShiftStarted" }, oneFactPer: ["shift", "at"], authoring: "device" },
  },
})
```

A handler that set an actor backlink drops it: the pipeline fills it from the actor.
