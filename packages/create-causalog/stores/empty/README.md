# causalog-app

A [causalog](https://github.com/hzmmohamed/causalog) project, created by `npm create causalog -- --empty`: one
domain with one event, the command that records it, one query, the model, its `Api` and one test, on the memory
store. Each file says what to add next in a `// Next:` comment, and its first line names the page of the
[getting-started guide](https://hzmmohamed.github.io/causalog/guide/) that explains it. The guide builds a
library that lends books; `npm create causalog` without `--empty` writes that end state.

| File | What | The guide's page |
|---|---|---|
| `src/events.ts` | the events, grouped by domain (`Registry.define`) | [2. Define events](https://hzmmohamed.github.io/causalog/guide/events) |
| `src/commands.ts` | the kit (`Model.kit`) and the commands | [3. Commands](https://hzmmohamed.github.io/causalog/guide/commands) |
| `src/queries.ts` | the queries: sources and a fold | [4. Queries](https://hzmmohamed.github.io/causalog/guide/queries) |
| `src/model.ts` | the model, its rules, and what `Verify.model` checks | [5. Verify](https://hzmmohamed.github.io/causalog/guide/verify) |
| `src/api.ts` | the `Api`: HTTP with OpenAPI, RPC and MCP | [6. Serve](https://hzmmohamed.github.io/causalog/guide/serve) |
| `src/server.ts` | a Node server over the memory store | [7. Deploying](https://hzmmohamed.github.io/causalog/guide/deploying) |
| `test/app.test.ts` | the command, the query, the `Api` and `Verify.model`, on the memory store | |
| `AGENTS.md` | for coding agents: the rules of the API and the mistakes they prevent (`CLAUDE.md` points to it) | |

## Commands

```sh
npm test                 # the test, Verify.model included, on the memory store
npm run typecheck

PORT=3000 npm run serve  # the Api over the memory store
curl -X POST localhost:3000/commands/ItemAdded -d '{"name":"a first item"}'
```

Node 22.18 or later runs the TypeScript files directly.

## Deploying

The memory store keeps the events in the server's process: a restart starts from none. To keep them, change the
store `src/server.ts` serves on: the SQLite store for one machine, or Postgres with its migrate step (the
[deploying page](https://hzmmohamed.github.io/causalog/guide/deploying)). `--template sqlite` and
`--template postgres` show each on the guide's library.
