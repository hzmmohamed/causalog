---
"graph-eventstore": minor
"graph-eventstore-postgres": minor
"graph-eventstore-sqlite": minor
"graph-eventstore-api": minor
"graph-eventstore-testing": patch
---

A command runs with `Commands.run(command, input)`, and a result has one obvious list of ids (AE08, DR-72); no old spelling is kept (DR-15).

- **`Commands.run(command, input)`**, a namespace in the root entry beside `Queries`: an Effect that succeeds with what the command appended (`CommandSuccess`) and fails with its refusal (`RequirementFailed`, `OptimisticLockError`, an input that does not decode) or an infrastructure error, typed. It needs the store and the services the command's `handle` reads. A command's own `execute` stays, for the Api, which wants the refusal as a value.
- **A result's ids.** In `AppendResult` (every store's `append`) and `CommandSuccess`, `ids` is the record of the chain's named events by the name given in the chain (was `namedIds`), `all` every id in chain order (was `ids`), and `appended` the ids this call stored (was `insertedIds`).
- **On the wire.** A command's RPC answer, its HTTP answer (and the OpenAPI schema of it) and its MCP tool's answer are `{ ids, all, appended, position, reply }` with the same meanings; the typed clients follow. Status codes and the error catalogue are unchanged.
