---
"causalog": minor
"@causalog/testing": minor
---

History rewrites, first half (RW02, DR-24). `Rewrite` (from `causalog`): `Rewrite.transform(name, { registry, tags, map })` names a pure change to the events of some tags (a new payload, new backlinks, or `undefined` for unchanged); `Rewrite.plan(store, transform, { rewriteKey? })` gives the whole new history parents first and the id map `old → new` of every event whose id changed, the changed ones and every descendant; salts and nonces a transform asks for are derived from `HMAC-SHA256(rewriteKey, oldEventId)` (`docs/spec/event-id.md` §4.1), so planning twice gives the same ids. `Rewrite.apply(plan, target)` writes the plan into an empty store through `insertReplicatedEvent`; `Rewrite.verify(original, rewritten, plan, { queries })` re-hashes every event of the copy and checks the query law for the queries and parameters given, failing `RewriteEventMismatch` or `RewriteQueryDiffers` (the first query and parameters that differ). New errors: `RewriteTransformInvalid`, `RewriteTargetNotEmpty`, `RewriteEventMismatch`, `RewriteQueryDiffers`.

`@causalog/testing`'s laws gain `Rewrite`: over generated histories, a transform verifies on its copy for queries that do not read what it changes, and the query that does is caught.
