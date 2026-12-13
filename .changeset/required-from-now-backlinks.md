---
"causalog": minor
"@causalog/testing": minor
---

Backlinks required of new events and absent on old ones (AE13, `docs/architecture/required-backlinks.md`). `addBacklink(tag, { key, target, required: "from-now" })` (no `migrate`) bumps the tag's payload revision by one and records it as the key's `requiredFrom`: writers (`DraftEventChain`, `Command.record`'s input) must supply the key, readers (`parents`, ancestors, `follow`) find it optional. Every store's `append` and replicated insert refuse an event recorded at or after `requiredFrom` without the key with the new `BacklinkMissing { eventTag, backlinkKey, rev, requiredFrom }` (in the root entry and the error catalogue; the hub answers it as a final refusal), and accept an earlier one, or one without `rev`, either way. `Registry.describe` gives such a key `requiredFrom` (the fingerprint of a registry without one is unchanged); `Registry.evolution` reports `RequiredFromNotAfterRevision` and `RequiredFromMoved`. `causalog/store` adds `RequiredFromNow` and `isRequiredFromNow`. `@causalog/testing`'s conformance suite checks the rule on every store, and `History.arbitrary` always fills a `"from-now"` key.

**Migrating:** `RequiredBacklinkKeys` and `OptionalBacklinkKeys` (`causalog/store`) are now `ReadRequiredBacklinkKeys` and `ReadOptionalBacklinkKeys` (a `"from-now"` key is optional to readers; writers' key sets are internal).

```ts
// Before
type Keys = RequiredBacklinkKeys<Backlinks>
// After
type Keys = ReadRequiredBacklinkKeys<Backlinks>
```
