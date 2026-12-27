---
"@causalog/api": minor
"@causalog/alchemy": minor
"@causalog/atom": minor
"causalog": patch
"create-causalog": minor
---

One `Api` namespace (AP-1, AP-2, AP-6, AT-3; DR-86). `@causalog/api`'s root exports `Api` and the wire types only:
the `Http` and `Ai` namespaces are gone, and what they served is in `Api`.

- **Three surfaces, one name each.** `Api.layerHttp(api, options?)` is now the HTTP endpoints and `/openapi.json`
  (it was the RPC group); `Api.layerRpc(api, { path? })` is the RPC group at `/rpc` that `Api.clientHttp` calls;
  `Api.layerMcp(api, options?)` is the MCP tools at `/mcp`.
- **All three at once (new).** `Api.layer(api, { http?, rpc?, mcp? })` mounts the three on a host's `HttpRouter`,
  each given its own options or `false` to leave it out. `Api.toWebHandler(api, services, options?)` is one `fetch`
  for all three (it was the RPC group only) and takes the same options.
- **The proposal flow** is `Api.confirm`, `Api.Proposals`, `Api.Proposal`, `Api.ProposalNotFound` and
  `Api.PROPOSAL_TTL_MILLIS`. `Api.Proposals`' key is `"causalog/api/Proposals"` (it was `"causalog/api/Ai/Proposals"`). `Api.confirm`'s `headers` now take
  `Headers.Input` (a plain record, as `Api.clientHttp`'s do), not only `Headers.Headers`: an additive widening.
- **The tools** are `Api.toToolkit` and `Api.layerToolkit` (its handlers), with `Api.ToolkitOptions`,
  `Api.McpOptions` and `Api.OperationUnknown`. The tool-building parts (`mcpTools`, `FindOperations`,
  `RunOperation`, `FIND_LIMIT`, `runOperationFailure`, `defaultMcpProtocols`) leave the public entry.
- **Paths:** `Api.openApiPath` (`"/openapi.json"`), `Api.rpcPath` (`"/rpc"`), `Api.mcpPath` (`"/mcp"`).
- **Types:** `Api.Services<A>` is what an `Api`'s handlers need (what `toWebHandler`'s layer provides); the
  services before middleware are no longer exported. `Api.Client<A>` is the type of `Api.clientHttp(A)`'s client:
  only what `A` exposes. `Api.ConfirmFailure` is how `Api.confirm` fails.

The wire does not change: the same HTTP paths, `/rpc`, `/mcp`, tool names and RPC tags.

`@causalog/alchemy`: `serve` builds its router with `Api.layer`, and keeps its options (`http`, `rpc` as a path,
`mcp`); `ServeOptions` types them as `Api.HttpOptions` and `Api.McpOptions`. `ServeRequirements` is `ServeServices`.

`@causalog/atom`: a query atom's `source` must be a client holding the query's `<name>.watch`, and a command atom's
the command's procedure, so an atom over a client of an `Api` that does not expose them is a type error.

`create-causalog`: a new project's Node server serves all three surfaces (`HttpRouter.serve(Api.layer(api))`), as
its `api.ts`'s `fetch` (`Api.toWebHandler`) does; the empty template's test calls `Api.toWebHandler`.

`causalog`: the error catalogue's `PlanChanged`, `ProposalNotFound` and `OperationUnknown` rows name `Api.confirm`
and the `Api`'s tools.

**Migrating:**

| Before | After |
|---|---|
| `import { Ai, Api, Http } from "@causalog/api"` | `import { Api } from "@causalog/api"` |
| `Api.layerHttp(api)` (the RPC group) | `Api.layerRpc(api)` |
| `Api.layerHttp(api, { path })` | `Api.layerRpc(api, { path })` |
| `Http.layer(api, options)` | `Api.layerHttp(api, options)` |
| `Ai.toMcp(api, options)` | `Api.layerMcp(api, options)` |
| `Layer.mergeAll(Http.layer(api), Api.layerHttp(api), Ai.toMcp(api))` | `Api.layer(api)` |
| `Http.toWebHandler(api, layer)` (HTTP only) | `Api.toWebHandler(api, layer, { rpc: false, mcp: false })`, or `Api.toWebHandler(api, layer)` for all three |
| `Api.toWebHandler(api, layer, { path })` (RPC only) | `Api.toWebHandler(api, layer, { http: false, mcp: false, rpc: { path } })` |
| `Http.toWebHandler(api, layer, { title })` | `Api.toWebHandler(api, layer, { http: { title } })` |
| `Http.toHttpApi`, `Http.openApi`, `Http.openApiPath` | `Api.toHttpApi`, `Api.openApi`, `Api.openApiPath` |
| `Http.Options` | `Api.HttpOptions` |
| `Http.commandsGroup`, `Http.queriesGroup`, `Http.answerEvent` | internal: write `/commands/`, `/queries/` |
| `Api.defaultPath`, `Ai.defaultMcpPath` | `Api.rpcPath`, `Api.mcpPath` |
| `Ai.toToolkit(api, options)` | `Api.toToolkit(api, options)` |
| `Ai.defaultMcpProtocols` | gone from the entry: `Api.layerMcp` accepts the same revisions unless `protocols` says otherwise; to pass them yourself (`McpTest.makeClient`, `McpServer.layerStdio`), list them from `effect/ai`'s `McpProtocol` (`[McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26]`) |
| `Ai.toolkitHandlers(api, options)` | `Api.layerToolkit(api, options)` |
| `Ai.mcpTools(api, options)` | `Api.layerMcp(api, { tools: options })`, or `McpServer.toolkit(Api.toToolkit(api, options))` with `Api.layerToolkit(api, options)` for stdio |
| `Ai.confirm`, `Ai.Proposals`, `Ai.Proposal`, `Ai.ProposalNotFound`, `Ai.PROPOSAL_TTL_MILLIS` | `Api.confirm`, `Api.Proposals`, `Api.Proposal`, `Api.ProposalNotFound`, `Api.PROPOSAL_TTL_MILLIS` |
| `Ai.ConfirmError` | `Api.ConfirmFailure` |
| `Ai.OperationUnknown`, `Ai.ToolkitOptions`, `Ai.McpOptions` | `Api.OperationUnknown`, `Api.ToolkitOptions`, `Api.McpOptions` |
| `Ai.ToolName`, `Ai.Tools`, `Ai.ToolsOf`, `Ai.CatalogueTools`, `Ai.ProposalsOf` | `Api.ToolName`, `Api.Tools`, `Api.ToolsOf`, `Api.CatalogueTools`, `Api.ProposalsOf` |
| `Ai.FindOperations`, `Ai.RunOperation`, `Ai.FIND_LIMIT`, `Ai.runOperationFailure` | gone from the entry: `Api.toToolkit(api, { mode: "catalogue" })` builds the catalogue's find and run tools |
| `Api.Requirements<A>` | `Api.Services<A>` |
| `Api.Services<CR, CN>` | no longer exported: `Api.Services<A>` of the `Api` |
| `RpcClient.RpcClient<Api.RpcsOf<A>, RpcClientError>` | `Api.Client<A>` |
| `ServeRequirements` (`@causalog/alchemy/Cloudflare`) | `ServeServices` |

A `Proposals` layer of your own keeps working: only the key it is looked up by changed, and `Api.Proposals` is the
class to implement.
