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

`Http.toWebHandler(api, storeLayer)` is one web `fetch` for the HTTP surface; `Api.toWebHandler` the same for RPC;
`Http.layer` and `Api.layerHttp` mount them on an Effect `HttpRouter` beside other routes. Calling it:

<<< @/../examples/getting-started/test/serve.test.ts#call

```ts
await post("/commands/LoanBook", { book, member: mary, day: "2026-12-14" })
// 200 { "ids": { "loan": "bciq…" }, "appended": ["bciq…"], "position": "…", … }
await post("/commands/LoanBook", { book, member: ali, day: "2026-12-14" })
// 409 { "_tag": "RequirementFailed", "requirementName": "BookIsAvailable",
//       "errorTypeName": "BookAlreadyLoaned", "message": "This book is on loan.", … }
await post("/queries/LoansOfMember", { member: mary })
// 200 { "value": [{ "loan": "bciq…", "book": "bciq…" }], "frontier": "…" }
```

`GET /queries/{name}/watch?params=<JSON>` answers with Server-Sent Events (`text/event-stream`): one event per
answer as it changes, its data `{ value, frontier }` and its `id:` the frontier, so a browser's `EventSource`
resumes where it left off (it sends `Last-Event-ID` when it reconnects):

```ts
const events = new EventSource(`/queries/LoansOfMember/watch?params=${encodeURIComponent(JSON.stringify({ member }))}`)
events.onmessage = (event) => render(JSON.parse(event.data).value)
```

From a terminal or a script, the [`causalog` command](./cli) does the same: `causalog run LoanBook --input …`,
`causalog watch LoansOfMember --params …`.

## Agents: confirmation and a catalogue

An agent gets the same commands and queries as tools (`Ai.toToolkit`, `Ai.mcpTools`, `Ai.toMcp`). Two options shape them:

- `confirm` (`"all"`, or command names): those commands' tools don't run. They plan the command
  (`Commands.plan`: decode, requirements and handler, as a run does, then the events it *would* append, nothing
  appended) and answer a proposal, kept by the `Ai.Proposals` port (`Ai.Proposals.layerMemory`, or your own).
  `Ai.confirm(api, id, { headers })` runs it, once, as whoever confirms. It is not a tool, so an agent can't
  confirm its own proposal: call it from the person's own request (their button).
- `mode: "catalogue"`: two tools whatever the `Api`'s size, `find_operations` (each operation's name,
  description and input schema) and `run_operation` (by name, input as JSON text), so the tool list and a
  model's prompt cache don't change as the model grows. `confirm` applies to it too.

```ts
const tools = Ai.mcpTools(api, { confirm: ["LoanBook"], mode: "catalogue" }) // needs Ai.Proposals
// the agent: run_operation LoanBook → { proposal: { id, plan: { events: [{ tag: "BookLoaned", … }] } } }
// the person, from their own request:
yield* Ai.confirm(api, proposalId, { headers })
```

The memory store keeps nothing between runs. The next step puts the same `Api` over Postgres.

Next: [deploying](./deploying).
