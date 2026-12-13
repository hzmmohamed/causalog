---
title: "1. Install"
---

# 1. Install

The library runs on Node 22.18 or later (and in browsers and Workers), on [Effect](https://effect.website) 4.
TypeScript 5.9 with `strict` is what CI checks the examples against.

```sh
npm install graph-eventstore effect
```

That is enough for steps 2 to 4: the model, and the memory store to run it on. The later steps each add a package:

```sh
npm install -D graph-eventstore-testing vitest @effect/vitest   # step 5: Verify.model
npm install graph-eventstore-api                               # step 6: the Api (HTTP, RPC, MCP)
npm install graph-eventstore-postgres @effect/sql-pg pg        # step 7: the Postgres store
```

Every package's peer dependencies are on those lines; `install.test.ts` fails if a package gains a peer this page
does not install. Deploying with Alchemy adds its own packages, named on [its page](./deploying).

> **Not on npm yet.** The packages publish with release 0.1. Until then, clone
> [the repository](https://github.com/hzmmohamed/graph-eventstore), run `pnpm install && pnpm build`, and work in
> `examples/getting-started`, which already depends on every package above.

## A first program

A registry with no events yet, and a memory store over it:

<<< @/../examples/getting-started/src/first.ts

```sh
node src/first.ts
# a memory store is open; it knows 0 event types
```

Node runs TypeScript files directly (it strips the types); any bundler or `tsx` works as well.

Next: [define events](./events).
