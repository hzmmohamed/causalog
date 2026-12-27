---
"causalog": minor
"@causalog/api": minor
"@causalog/testing": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"create-causalog": minor
---

A command's failures by their own names (API G3d, #496).

A refusal is an error tagged by the name given to `refuse`: `refuse("BookAlreadyLoaned", "…")` makes a schema error class (`Schema.TaggedError`), and a command it refuses fails with `{ _tag: "BookAlreadyLoaned", requirement, message, subjectId?, others }`, caught with `Effect.catchTag("BookAlreadyLoaned", …)`. `Commands.run`'s failure type is the command's own refusals, `AppendConflicted` and `InputInvalid`. When several requirements refuse one run, the first in `requires`' order gives the tag and `others` lists the rest. `Requirement.isRefusal` tells a refusal from another error; `Requirement.AnyRefusal` is the schema of any refusal on the wire.

A requirement's functions take the answer, then the parameters: `detail: (answer, params) => string | Requirement.Refused` replaces `fails: (params, answer) => Refused`, and `or: [refuse(…)]` replaces `alsoRefusesWith`. `Requirement.Refused({ name, message, subjectId })` names one of `or`'s refusals by `name` (it was `errorTypeName`). A requirement's metadata holds `otherwise` and `or` (the refusal classes), and a command's `requirementErrors` lists the classes (`tag`, `defaultMessage`); `ErrorsOf` reads their `tag`.

A conflict: the store's `OptimisticLockError` is `ContextChanged` in `causalog/store`, with `reads` (the context's pinned reads by name) beside the two sequence numbers, and a message that names them. A command whose append conflicts on every attempt its retries allow fails with `AppendConflicted { command, attempts, reads }` at the root, whose message names the command and its reads and says to run the command again.

Every `ErrorCatalogue` entry has a `link` to its row on the docs site's errors page (`…/reference/errors#<tag lower-cased>`), and every refusal links the `CommandRefused` row (`link` on the refusal and on its class).

Breaking: `RequirementFailed`, `RequirementViolation`, `RequirementErrorInfo` and `OptimisticLockError` leave the root; `fails` and `alsoRefusesWith` leave `Requirement.make`.

`@causalog/api` (breaking): a command's procedure, its HTTP endpoint and its agent tool fail with the command's refusals by their own tags (409) and with `AppendConflicted` (409, retryable), the same as in process; `ConflictRetryExhausted` goes. The OpenAPI document lists each command's refusals. The CLI reads a refusal by its `requirement`.

`@causalog/testing`: the conformance contracts expect `ContextChanged` from a stale append and `AppendConflicted` from a command; `Explore` and `Story` read refusals by their tags and keep their outcomes' shape.

`@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv` (breaking): a stale append fails with `ContextChanged`.

`create-causalog`: the template's `AGENTS.md` teaches rule 7's new shape.

Migration:

- `RequirementFailed` → the refusal's own tag: `Effect.catchTag("BookAlreadyLoaned", …)` where code matched `_tag === "RequirementFailed"` and then its `errorTypeName`.
- `errorTypeName` is gone: `_tag` is the name given to `refuse`.
- `requirementName` → `requirement`.
- `violations` → `others`, which leaves out the first refusal (the error itself is the first): `[error, ...error.others]` is the old `violations`, each with `_tag` for `errorTypeName` and `requirement` for `requirementName`.
- `fails: (params, answer) => Refused` → `detail: (answer, params) => string | Refused`; `alsoRefusesWith` → `or`; `Refused({ errorTypeName })` → `Refused({ name })`.
- `requirementErrors[i].errorTypeName` → `.tag`, `.defaultMessage` stays; `metadata.errorTypeName` → `metadata.otherwise.tag`.
- `OptimisticLockError` → `ContextChanged` from `causalog/store` for a store's own append (its sequence numbers stay), or `AppendConflicted` from the root for a command's run (`attempts`, `reads`, no sequence numbers).
- `ConflictRetryExhausted` (`@causalog/api`) → `AppendConflicted`.
- On the wire, for a client not written in TypeScript: a refusal's JSON was `{ "_tag": "RequirementFailed", "requirementName", "errorTypeName", "message", "subjectId"?, "violations": [{ "requirementName", "errorTypeName", "message", "subjectId"? }] }` and is now `{ "_tag": "<the refusal's name>", "requirement", "message", "subjectId"?, "others": [{ "_tag", "requirement", "message", "subjectId"? }] }`, still HTTP 409; a refusal is any 409 whose body has `requirement` and `others`. `{ "_tag": "ConflictRetryExhausted", "message" }` is now `{ "_tag": "AppendConflicted", "command", "attempts", "reads": [...] }`, still 409 and retryable. A client whose model is older than the server's decodes a refusal it does not declare as a plain object with those fields.
