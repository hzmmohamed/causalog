---
title: "6. Serve"
---

# 6. Serve

`Api.make` (from `@causalog/api`) turns the model into what a client calls, exposing only the commands and
queries listed, by value:

<<< @/../examples/getting-started/src/api.ts

One `Api` gives three surfaces:

| Surface | Route | For |
|---|---|---|
| HTTP | `POST /commands/{name}`, `POST /queries/{name}`, `GET /queries/{name}/watch`, `GET /openapi.json` | any HTTP client; the OpenAPI document describes each operation |
| RPC | `POST /rpc` | `Api.clientHttp(api, { baseUrl })`, a typed client; each query's `{name}.watch` is a stream |
| MCP | `POST /mcp` | any MCP client: each command and query is a tool, described by its `description` (a tool call is one-shot: no watch) |

`Api.toWebHandler(api, storeLayer)` is one web `fetch` for all three. On an Effect `HttpRouter`, beside other
routes, `Api.layerHttp`, `Api.layerRpc` and `Api.layerMcp` mount one surface each, and `Api.layer` mounts all three
(`Api.layer(api, { mcp: false })` leaves one out; `toWebHandler` takes the same options). A host that serves the
RPC group itself takes its handlers as a layer, `Api.layerHandlers(api)`; the `Api` keeps them to itself otherwise.
A command whose `handle` reads the actor needs one per request: `Api.withAuthentication` or
`Api.withRequestContext` builds it, or `Actor.layer` in the services provides one. Without any of them,
`toWebHandler` does not compile, and its error names the commands that read the actor; served anyway (the layer
cast), such a command answers 500, and with `debug: true` its message says the same.
`Api.tap(api, { command: (name, success) => … })` is an `Api` of the same type whose commands run the hook after
each success, with its commit token (`success.position`), on every surface; a refusal or a query runs nothing.
Calling it:

<<< @/../examples/getting-started/test/serve.test.ts#call

<<< @/../examples/getting-started/test/serve.test.ts#http

`GET /queries/{name}/watch?params=<JSON>` answers with Server-Sent Events (`text/event-stream`): one event per
answer as it changes, its data `{ value, position }` and its `id:` the position, so a browser's `EventSource`
resumes where it left off (it sends `Last-Event-ID` when it reconnects):

```ts example
/** In a browser: renders a member's loans now, and again each time they change. */
export const follow = (member: string, render: (loans: unknown) => void): EventSource => {
  const params = encodeURIComponent(JSON.stringify({ member }))
  const events = new EventSource(`/queries/LoansOfMember/watch?params=${params}`)
  events.onmessage = (event) => render(JSON.parse(event.data).value)
  return events
}
```

From a terminal or a script, the [`causalog` command](./cli) does the same: `causalog run LoanBook --input …`,
`causalog watch LoansOfMember --params …`.

A client sends the input encoded (JSON), and the server decodes it: one that does not decode answers
`InputInvalid` (HTTP 400), the same error `Commands.run` fails with in process. A defect, or a statement the store
rejected, answers 500 with no detail, its cause logged on the server. For development,
`Api.make(model, { expose, debug: true })` keeps that detail in the answer; leave it off in production.

## Agents: confirmation and a catalogue

An agent gets the same commands and queries as tools (`Api.layerMcp`, or `Api.toToolkit` with its handlers
`Api.layerToolkit` for `effect/ai`). Two options, `layerMcp`'s `tools`, shape them:

- `confirm` (`"all"`, or command names): those commands' tools don't run. They plan the command
  (`Commands.plan`: decode, requirements and handler, as a run does, then the events it *would* append, nothing
  appended) and answer a proposal, kept by the `Api.Proposals` port (`Api.Proposals.layerMemory`, or your own).
  A plan's events carry their payloads encoded, and a backlink to an earlier event of the same plan as
  `{ ref: "<name>" }`; its `reply` is encoded with the command's reply schema.
  `Api.confirm(api, id, { headers })` appends **exactly the plan's events, or nothing** (DR-80): it runs the
  command again as whoever confirms and appends only when that run drafts the same events, against the
  position the plan read at. A plan made as someone else, or one an event stored since has overtaken, is
  refused with `PlanChanged` (`reason: "events"` or `"moved"`); a requirement that no longer holds refuses as a
  run does. `confirm` is not a tool, so an agent can't confirm its own proposal: call it from the person's own
  request (their button).
- `mode: "catalogue"`: two tools whatever the `Api`'s size, `find_operations` (each operation's name,
  description and input schema) and `run_operation` (by name, input as JSON text), so the tool list and a
  model's prompt cache don't change as the model grows. `confirm` applies to it too, and a failure is the same
  tagged result as a per-operation tool's (a refusal by its name, `InputInvalid`, …), plus `OperationUnknown` for a
  name the `Api` does not expose.

A proposal lasts 30 minutes (`Api.PROPOSAL_TTL_MILLIS`). A confirm that appends uses it up, and so does one
refused for good (`PlanChanged` `"moved"`, a refusal): ask the agent again. So does any failure once the
append has started (storage out of reach, a defect, a cancelled request): the events may have been stored, and a
second confirm would store them twice. Check what was appended, then ask the agent again if it wasn't. Only a
failure known to come before the append keeps the proposal, for the right person to confirm again until it
expires: `PlanChanged` `"events"`, a refused credential, an input that no longer decodes, storage out of reach
while the command reads. Two confirms never run one proposal: the second gets `ProposalNotFound`.

A plan shows a handler-set `occurredAt` (it is part of the event's id), and confirm compares it like any other
field: a handler that stamps the current time drafts another event a minute later, and is refused as
`PlanChanged` `"events"`. A command meant to be confirmed takes such a time in its input.

```ts example
import { Schema as S } from "effect"
import type { Headers } from "effect/http"
import { Model, Registry } from "causalog"
import { Api } from "@causalog/api"

const library = Registry.define({
  Catalog: {
    BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
    MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
  },
  Lending: {
    BookLoaned: { payload: { day: S.String }, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: ["book", "member", "day"] },
  },
})
const { Command, Id } = Model.kit(library)
const LoanBook = Command.make("LoanBook", {
  description: "Lends a book to a member.",
  offline: false,
  input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), day: S.String },
  emits: ["BookLoaned"],
  handle: (input, chain) =>
    chain.add("loan", { tag: "BookLoaned", payload: { day: input.day }, backlinks: { book: input.book, member: input.member } }),
})
const Library = Model.make("Library", { events: library, commands: [LoanBook], queries: [], rules: [] })
const api = Api.make(Library, { expose: { commands: [LoanBook], queries: [] } })

// The agent sees two tools; `run_operation LoanBook` answers
// { proposal: { id, plan: { events: [{ tag: "BookLoaned", … }] } } } and appends nothing.
// Give the router and `confirmLoan` the same `Api.Proposals` (one `Api.Proposals.layerMemory`, built once).
const tools = Api.layerMcp(api, { tools: { confirm: ["LoanBook"], mode: "catalogue" } })

/** The person, from their own request: fails with `Api.ConfirmFailure` (`ProposalNotFound`, `PlanChanged`, …). */
export const confirmLoan = (proposalId: string, headers: Headers.Input) => Api.confirm(api, proposalId, { headers })
```

The memory store keeps nothing between runs. The next step puts the same `Api` over Postgres.

Next: [deploying](./deploying).
