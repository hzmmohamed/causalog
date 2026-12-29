---
title: Getting started
---

# Getting started

From `npm install` to a deployed Worker in seven steps, building one small domain: a library that lends books.
Every step is a page, and every page's code is a file in the repository
([`examples/getting-started`](https://github.com/hzmmohamed/causalog/tree/main/examples/getting-started))
that CI type-checks and runs: the code below each heading is included from those files, not copied, and each page
has a test named after it (`test/<page>.test.ts`). The guide cannot drift from the library without CI failing.

| Step | Page | What you write | Its test |
|---|---|---|---|
| 1 | [Install](./install) | the packages, and a first program | `install.test.ts` |
| 2 | [Define events](./events) | `Registry.define`: events, backlinks, what makes a fact one fact | `events.test.ts` |
| 3 | [Commands](./commands) | `Command.record`, `Command.make` and a requirement | `commands.test.ts` |
| 4 | [Queries](./queries) | `Query.make` and `Queries.run` | `queries.test.ts` |
| 5 | [Verify](./verify) | `Model.make`, a rule, and `Verify.model` | `verify.test.ts` |
| 6 | [Serve](./serve) | `Api.make`: HTTP with OpenAPI, RPC and MCP | `serve.test.ts` |
| 7 | [Deploying](./deploying) | with Alchemy (a Cloudflare Worker over Neon) and without it (`Config`) | `deploying.test.ts` |

[Stores](./stores) compares the four stores a model runs on (memory, SQLite, Postgres and key-value). For a phone
app, [Offline answers](./offline) shows answers that are provisional until the hub acknowledges them,
and a request the hub decides (`offline.test.ts`).

To run the guide's code yourself, in a clone of the repository:

```sh
pnpm install && pnpm build
pnpm --filter causalog-example-getting-started test
```

To start a project from the guide's end state instead (once the packages are on npm, with release 0.1):

```sh
npm create causalog@latest my-app
```

It writes the guide's code (every step's source and the tests that run on the memory store) into `my-app`; CI
scaffolds it from the packed packages and runs its tests and type-check. [Install](./install#start-from-the-template)
says how to scaffold it from a clone until then.

Every name the guide uses comes from the library's root entry (`causalog`), except the memory store
(`causalog/memory`) and the separate packages for the Api, the tests, Postgres and Alchemy. Words such as
*requirement*, *rule* and *domain* mean what the [first-principles page](/first-principles) says they mean. The
[glossary](./glossary) lists every such word, [Imports](./imports) where each name comes from, and
[Refusals and errors](./errors) every error and what to do about it.
