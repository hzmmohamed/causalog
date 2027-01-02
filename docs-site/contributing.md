---
title: Contributing to the docs
---

# Contributing to the docs

The site is [VitePress](https://vitepress.dev), built statically from `docs-site/`.

| Command | What it does |
|---|---|
| `pnpm docs:build` | Generates the reference pages, then builds the site into `docs-site/.vitepress/dist`. |
| `pnpm docs:dev` | The same pages, served locally with live reload. |
| `pnpm docs:examples` | Extracts every example from the pages and type-checks it (needs `pnpm build` first), and type-checks the examples in the packages' comments. |

CI runs `pnpm docs:examples` and `pnpm docs:build` on every pull request (the `docs` job).

## Reference pages are generated

`docs-site/reference/` is written by `node scripts/docs-site.ts reference`: one page per entry point of
`api/*.api.md`, written from the packages' source, with a section per member that `node scripts/api-members.ts`
lists (its signature, then its doc comment with the comment's examples); then `api/errors.md` and
`docs/spec/*.md`. It is git-ignored: change the source (a member's comment or declaration; `ErrorCatalogue.ts`,
then `pnpm error-catalogue`; or the spec), never the page.

## Examples are type-checked

A code block whose info string is `ts example` is an example:

````md
```ts example
import { Registry } from "causalog"

export const registry = Registry.define({})
```
````

`pnpm docs:examples` writes each one to `packages/causalog/examples/docs/<page>.<n>.ts` and runs
`tsgo -p examples.tsconfig.json` over them. An example is a whole module: it imports what it uses, by the
package's published name (`causalog`, `causalog/memory`, …), exactly as a reader would write it.
A `ts` block without the marker fails the check, so every TypeScript block on a page is either a checked
example or included from `examples/` (below); write output and pseudo-code as `text`. A package's README and the
core's `AGENTS.md` are checked the same way, from the package's own folder (`packages/<dir>/build/docs-examples/`),
so their examples resolve against that package's dependencies.

The packages' comments are checked too (`scripts/api-members.ts --examples`). An example of a member is a
`**Example** (A title)` line in its own comment, then a ` ```ts ` block: a whole module, type-checked in memory
against the source, with no build. It imports by package name, and may import the guide's model as
`./library.js` (`import { library, LoansOfBook } from "./library.js"`, the model `examples/getting-started/src`
builds). An example that does not compile fails `pnpm docs:examples`.

## The guide's code is included, and run

The getting-started pages (`docs-site/guide/`) carry no code of their own: each block is included from
`examples/getting-started` with VitePress's snippet syntax, a whole file or a `// #region name` of one:

```md
<<< @/../examples/getting-started/src/events.ts
<<< @/../examples/getting-started/test/commands.test.ts#run
```

That package type-checks and runs in CI like any other (`pnpm typecheck`, `pnpm test`), with one test per page,
named after it (`test/install.test.ts` for `guide/install.md`). Change the code there, and the page follows; a page
that names something the code no longer has fails its test (`install.test.ts` reads the install commands,
`deploying.test.ts` the `Config` table and the Alchemy commands).

## The Durable Object tests run in workerd

`@causalog/do` runs its tests on a Node shim of a Durable Object's storage, and `src/test/Workerd.test.ts` runs them
in `workerd`, the runtime of Cloudflare Workers, too: the conformance suite on SQLite-backed objects, the probes that
compare the shim with workerd, a unit evicted and restarted, and appends that race. `workerd` is a dev dependency of
the package, pinned exactly; no wrangler, Miniflare or `vitest-pool-workers` (DR-34). The test starts it itself, so it
needs nothing beyond `pnpm install` and runs in `pnpm test` and in CI's `check` job. To run it alone, in
`packages/do`:

```sh
pnpm exec vitest run src/test/Workerd.test.ts
```

It takes about a minute: a unit must sit idle until workerd evicts it. Its harness is `src/test/workerd/Harness.ts`,
which bundles the Worker of `src/test/workerd/Worker.ts` with esbuild.

To move the pin: set `workerd` in `packages/do/package.json` to the release wanted, set `compatibilityDate` in
`Harness.ts` to that release's date (`workerd --version` prints it), run `pnpm install`, then the test. A probe whose
verdict changed means workerd changed what it accepts: make the shim (`src/Shim.ts`) follow it in the same pull
request.
