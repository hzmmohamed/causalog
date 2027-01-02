---
title: "1. Install"
---

# 1. Install

The library runs on Node 22.18 or later (and in browsers and Workers), on [Effect](https://effect.website) 4.
TypeScript 5.9 with `strict` is what CI checks the examples against.

```sh
npm install causalog effect
```

That is enough for steps 2 to 4: the model, and the memory store to run it on. The later steps each add a package:

```sh
npm install -D @causalog/testing vitest @effect/vitest   # step 5: Verify.model
npm install @causalog/api                               # step 6: the Api (HTTP, RPC, MCP)
npm install @causalog/postgres @effect/sql-pg pg        # step 7: the Postgres store
```

A program that runs somewhere other than a server adds the packages for that place:

```sh
npm install @causalog/sqlite @effect/sql-sqlite-node   # the SQLite store (Node)
npm install @causalog/kv                                # the key-value store (a phone, a browser)
npm install causalog @causalog/do @causalog/sqlite effect  # the store of a Cloudflare Durable Object, its limits and a Node shim
npm install @causalog/sync                              # sync between devices and a hub
npm install @causalog/atom                              # query and command atoms for a UI
npm install @causalog/auth-oidc                         # bearer tokens verified against an issuer's key set
```

Every package's peer dependencies are on those lines; `install.test.ts` fails if a package gains a peer this page
does not install. Deploying with Alchemy adds its own packages, named on [its page](./deploying).

> **Not on npm yet.** The packages publish with release 0.1. Until then, clone
> [the repository](https://github.com/hzmmohamed/causalog), run `pnpm install && pnpm build`, and work in
> `examples/getting-started`, which already depends on the packages of steps 1 to 7.

## The packages

| Package | What it holds | Page |
|---|---|---|
| `causalog` | The model (`Registry`, `Model` and its kit, which makes every `Command`, `Query`, `Requirement` and `Rule`; the types `Fold`, `Query`, `Rule`), running it (`Commands`, `Queries`), the `Actor`, the `Authentication` port and the `Clock`; `causalog/memory` is the memory store, `causalog/store` the store contract a store implements | steps 2 to 4 |
| `@causalog/testing` | `Verify.model` and the store laws; `@causalog/testing/sync` runs a hub and devices in one process | [Verify](./verify) |
| `@causalog/api` | `Api.make`: the exposed commands and queries over HTTP (with OpenAPI), RPC and MCP, and typed clients. It also ships the `causalog` command | [Serve](./serve), [Command line](./cli) |
| `@causalog/postgres` | The Postgres store, over `@effect/sql-pg` | [Deploying](./deploying) |
| `@causalog/sqlite` | The SQLite store, over `@effect/sql-sqlite-node` | [Stores](./stores) |
| `@causalog/kv` | The key-value store, over any synchronous key-value storage that tells its listeners which key changed; it ships a memory backing and no driver | [Stores](./stores) |
| `@causalog/do` | A Cloudflare Durable Object: the part of its SQL storage causalog calls and its limits; `@causalog/do/testing` is that storage in Node, over `node:sqlite`, for tests. `UnitStore.layer(registry, { storage })` is the store on the object, one whole store built from its `ctx.storage` | [Imports](./imports#stores) |
| `@causalog/sync` | The sync protocol (`@causalog/sync`), the hub (`@causalog/sync/hub`) and the device (`@causalog/sync/device`) | [Sync](./sync) |
| `@causalog/atom` | `Atoms.local` and `Atoms.client`: query and command atoms, built on `effect/reactivity` | [Offline answers](./offline) |
| `@causalog/auth-oidc` | `Oidc`: JWTs from any OpenID Connect provider, verified against its key set, behind the `Authentication` port | [Identity](./identity) |
| `@causalog/alchemy` | Deploying with Alchemy: a Cloudflare Worker over Neon | [Deploying](./deploying) |
| `json-logic-effect` | The predicate language of `.where`, in memory and compiled to Postgres and SQLite (a dependency of `causalog`, installed with it) | [Queries](./queries) |
| `create-causalog` | The project templates: the guide's end state on Postgres, memory or SQLite, and an empty model | [below](#start-from-the-template) |

Every package's exported API is listed in the [reference](/reference/), generated from the repository's API
reports on every build. [Imports](./imports) lists each package's entry points and which names come from each.

## Start from the template

`create-causalog` writes the guide's end state into a new folder: every step's source, and the tests that run the
commands, the queries, the `Api` and `Verify.model` on the memory store.

```sh
npm create causalog@latest my-app     # or: pnpm create causalog my-app
cd my-app
npm install
npm test
```

The folder must be new or empty, and the project is named after it. The template is generated from
`examples/getting-started` when `create-causalog` is built, so it is always the code CI runs.

The guide's end state serves on Postgres. `--template` names the store the project's server runs on instead, and
`--empty` starts from a model with one event (after `npm create`, the creator's flags follow `--`):

```sh
npm create causalog@latest my-app -- --template sqlite
```

| Flag | The project | Deploying it |
|---|---|---|
| `--template postgres` (the default) | the guide's end state: `src/database.ts`, `src/migrate.ts` and `src/server.ts` over Postgres | `npm run migrate` gates the deploy and applies the schema, then `npm run serve` ([Deploying](./deploying)) |
| `--template memory` | the same project, its server over the memory store: no `database.ts` or `migrate.ts`, no database packages | nothing to provision, and nothing kept when the process stops: a demo or a test server |
| `--template sqlite` | the same project, its server over the SQLite store (`@causalog/sqlite`), in the file `DATABASE_FILE` names | one process on one machine; when the server starts, `src/gate.ts` checks the deploy against the manifest kept at `DEPLOYED_MANIFEST` (`Deployment.gate`, as `migrate.ts` does on Postgres; no file there is a first deploy), then the store applies the schema to the file, with no migrate step ([Stores](./stores), [Deploying](./deploying)) |
| `--empty` | one domain with one event, the `Command.record` that records it, one query, the model, its `Api`, a server over the memory store and one test, each file with a `// Next:` comment | as `--template memory`; it runs on the memory store only |

Every template tests on the memory store, needs no database to run `npm test`, and holds the same `AGENTS.md`. The
three stores share every file but their store's own (the server's, Postgres's `database.ts` and `migrate.ts`,
SQLite's `database.ts` and `gate.ts`), and every test.

> **Before the packages are on npm**, `npm create causalog` has nothing to fetch. In a clone of the repository,
> `node scripts/create-smoke.ts --keep` does what a user would: it packs every package, scaffolds the template
> with `npm create` and `pnpm create` from the packed creator, then scaffolds `--template memory`,
> `--template sqlite` and `--empty`, installs each project with the causalog packages taken from their tarballs,
> runs its tests and type-check, and prints the folder it kept (the default project is its `app-npm` folder, the
> others `app-memory`, `app-sqlite` and `app-empty`).

## A first program

A registry with no events yet, and a memory store over it. `yield* EventStore.for(registry)` gives the store
typed by the registry, so its reads know the registry's tags (a bare `yield* EventStore` is the untyped store):

<<< @/../examples/getting-started/src/first.ts

```sh
node src/first.ts
# a memory store is open; it knows 0 event types
```

Node runs TypeScript files directly (it strips the types); any bundler or `tsx` works as well.

Next: [define events](./events).
