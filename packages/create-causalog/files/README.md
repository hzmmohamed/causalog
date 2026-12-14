# causalog-app

A [causalog](https://github.com/hzmmohamed/causalog) project, created by
`npm create causalog`: the end state of the
[getting-started guide](https://hzmmohamed.github.io/causalog/guide/), a library that lends books. Replace
its domain with yours, one file at a time; each file's first line names the guide's page that explains it.

| File | What | The guide's page |
|---|---|---|
| `src/events.ts` | the events, grouped by domain (`Registry.define`) | [2. Define events](https://hzmmohamed.github.io/causalog/guide/events) |
| `src/commands.ts` | the commands and the requirements they check | [3. Commands](https://hzmmohamed.github.io/causalog/guide/commands) |
| `src/queries.ts` | the queries: sources and a fold | [4. Queries](https://hzmmohamed.github.io/causalog/guide/queries) |
| `src/model.ts` | the model, its rule, and what `Verify.model` checks | [5. Verify](https://hzmmohamed.github.io/causalog/guide/verify) |
| `src/api.ts` | the `Api`: HTTP with OpenAPI, RPC and MCP | [6. Serve](https://hzmmohamed.github.io/causalog/guide/serve) |
| `src/database.ts`, `src/migrate.ts`, `src/server.ts` | Postgres: the schema, then a Node server | [7. Deploying](https://hzmmohamed.github.io/causalog/guide/deploying) |
| `src/offline.ts` | a phone's request, decided on the hub; answers while offline (`@causalog/atom`) | [Offline answers](https://hzmmohamed.github.io/causalog/guide/offline) |
| `test/*.test.ts` | one test per page, on the memory store | |

## Commands

```sh
npm test                 # every test, Verify.model included, on the memory store (no database)
npm run typecheck

DATABASE_URL=postgres://… npm run migrate            # apply the store's schema, once per deploy
DATABASE_URL=postgres://… PORT=3000 npm run serve    # the Api over Postgres
curl -X POST localhost:3000/commands/BookAdded -d '{"title":"Seeing Like a State","isbn":"978-0300078152"}'
```

Node 22.18 or later runs the TypeScript files directly. Deploying to a Cloudflare Worker over Neon with
[Alchemy](https://alchemy.run) is on the [deploying page](https://hzmmohamed.github.io/causalog/guide/deploying).
