---
"graph-eventstore": minor
---

`Command.record(tag, { offline, description?, requires? })` on a kit (`Model.kit(registry)`, AE06, DR-67): the command derived from a fact. Its name is the tag; its input is the event's payload fields and backlinks, flat (a required backlink an `Id.existing` of its tag, a union backlink an id of any member tag, an optional backlink an optional field); it appends that one event, named by the tag in camel case (`namedIds.courierOnboarded`). Its description defaults to "Records " and the event's description ("Records a <tag in words>." when the event has none); `requires` takes requirements over its own input, as `Command.make`'s. It is an ordinary `CommandDefinition`: the Api exposes it under the tag (`POST /commands/<Tag>`, the RPC procedure, the OpenAPI operation, the MCP tool).
