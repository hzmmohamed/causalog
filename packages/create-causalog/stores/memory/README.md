# causalog-app

A [causalog](https://github.com/hzmmohamed/causalog) project, created by
`npm create causalog`: the end state of the
[getting-started guide](https://hzmmohamed.github.io/causalog/guide/), a library that lends books. Replace
its domain with yours, one file at a time; each file's first line names the guide's page that explains it.

| File | What | The guide's page |
|---|---|---|
| `src/first.ts` | a first program, to check the install: `node src/first.ts` | [1. Install](https://hzmmohamed.github.io/causalog/guide/install) |
| `src/events.ts` | the events, grouped by domain (`Registry.define`) | [2. Define events](https://hzmmohamed.github.io/causalog/guide/events) |
| `src/commands.ts` | the commands and the requirements they check | [3. Commands](https://hzmmohamed.github.io/causalog/guide/commands) |
| `src/queries.ts` | the queries: sources and a fold | [4. Queries](https://hzmmohamed.github.io/causalog/guide/queries) |
| `src/model.ts` | the model, its rule, and what `Verify.model` checks | [5. Verify](https://hzmmohamed.github.io/causalog/guide/verify) |
| `src/api.ts` | the `Api`: HTTP with OpenAPI, RPC and MCP | [6. Serve](https://hzmmohamed.github.io/causalog/guide/serve) |
| `src/server.ts` | a Node server over the memory store: nothing to run beside it, nothing kept when it stops | [7. Deploying](https://hzmmohamed.github.io/causalog/guide/deploying) |
| `src/offline.ts` | a phone's request, decided on the hub; answers while offline (`@causalog/atom`) | [Offline answers](https://hzmmohamed.github.io/causalog/guide/offline) |
| `test/*.test.ts` | one test per page, on the memory store | |
| `AGENTS.md` | for coding agents: the rules of the API and the mistakes they prevent (`CLAUDE.md` points to it) | |

## Making it yours

Replace the library with your domain in this order. Every later file reads the events' tags, so after step 1
`npm run typecheck` lists each place that still names a book's events, and each later step clears part of that
list:

1. **`src/events.ts`**: your events.
2. **`src/commands.ts`**: your commands, the queries their requirements read, and the requirements.
3. **`src/queries.ts`**: the other queries.
4. **`src/model.ts`**: your rules, and the setup `Verify.model` starts from.
5. **`src/api.ts`**: what you expose. Then **`src/offline.ts`**, if a phone records offline, or delete it and its
   test.
6. **`test/`**: one test per file above; rewrite each as you replace its file.

`src/server.ts` names no event: it keeps working with your model.

This project serves on the memory store (`npm create causalog -- --template memory`). The guide's own end state serves on
Postgres (`--template postgres`, the default); `--empty` writes a model with one event to start from.
`npm create causalog` writes into a folder that must be new or empty, and leaves installing and `git init` to you
(no `--yes`, `--pm` or `--no-git` yet).

## Commands

```sh
npm test                 # every test, Verify.model included, on the memory store
npm run typecheck

PORT=3000 npm run serve  # the Api over the memory store
curl -X POST localhost:3000/commands/BookAdded -d '{"title":"Seeing Like a State","isbn":"978-0300078152"}'
```

Node 22.18 or later runs the TypeScript files directly.

## Deploying

The memory store keeps the events in the server's process: a restart starts from none, and two processes never
see each other's. It suits a demo, a prototype or a test server, with nothing to provision and no schema to apply.
To keep the events, serve on a store that does: `src/server.ts`'s `Store` is the one line to change, to the SQLite
store for one machine (a project from `--template sqlite` shows it) or to Postgres with its migrate step (the
[deploying page](https://hzmmohamed.github.io/causalog/guide/deploying), or `--template postgres`).
