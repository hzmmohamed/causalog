---
title: "6. Serve"
---

# 6. Serve

`Api.make` (from `graph-eventstore-api`) turns the model into what a client calls, exposing only the commands and
queries listed, by value:

<<< @/../examples/getting-started/src/api.ts

One `Api` gives three surfaces:

| Surface | Route | For |
|---|---|---|
| HTTP | `POST /commands/{name}`, `POST /queries/{name}`, `GET /openapi.json` | any HTTP client; the OpenAPI document describes each operation |
| RPC | `POST /rpc` | `Api.clientHttp(api, { baseUrl })`, a typed client |
| MCP | `POST /mcp` | any MCP client: each command and query is a tool, described by its `description` |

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

The memory store keeps nothing between runs. The next step puts the same `Api` over Postgres.

Next: [deploying](./deploying).
