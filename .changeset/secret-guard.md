---
"causalog": minor
---

The `Secret` guard (I10, `authentication.md` §3.2). `Access.Secret` brands a live secret (a password, a one-time code, a link token, a key). `Registry.define` (and `revisePayload`) refuses a payload that holds an `Access.Secret` or an Effect `S.Redacted`, at any depth, with an error naming the event and the field (`link.key` when nested); `Deployment.manifest` refuses a query whose parameters hold one, naming the query and the parameter. New lint: `DomainLint.secretFields(registry, { allow: ["Tag.field"] })` reports each payload field named `token`, `password`, `secret`, `code` or `otp` that is not an `Access.Digest`, as `{ tag, field, message }`.

`Access.Digest` now carries a marker annotation (`causalog/access`), so a schema description that includes it differs from a plain string's. No shipping registry or query used it.

**Migrating:** an event or query that held a `Redacted` (or a secret by any other type) holds its digest instead: `Access.Digest`, keyed with a secret the server holds.
