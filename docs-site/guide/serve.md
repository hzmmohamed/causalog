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

The memory store keeps nothing between runs. The next step puts the same `Api` over Postgres.

Next: [deploying](./deploying).
