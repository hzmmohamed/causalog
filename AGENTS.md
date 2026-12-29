# Working on causalog (for coding agents and contributors)

This file is for work on this repository. An agent writing an application *with* causalog reads
[`packages/causalog/AGENTS.md`](packages/causalog/AGENTS.md) instead: the package ships it, and every project
`npm create causalog` makes gets a copy.

## Layout

| Path | What it holds |
|---|---|
| `packages/causalog` | the core: the model (root entry), the store contract (`causalog/store`), the memory store (`causalog/memory`), the store kit (`causalog/internal`) |
| `packages/*` | the other published packages (`@causalog/postgres`, `sqlite`, `kv`, `sync`, `api`, `atom`, `testing`, `alchemy`, `auth-oidc`), `json-logic-effect` and `create-causalog` |
| `examples/getting-started` | the guide's code, included by its pages and copied into `create-causalog`'s template |
| `examples/company` | the reference example: a shipping company, its Api, its sync, its Alchemy stack |
| `examples/qa-archive` | a Q&A site's public dump replayed as events, in stages: benchmarks on real history, a read-only site on Cloudflare |
| `docs-site/` | the docs site (VitePress); `docs-site/reference/` is generated |
| `api/` | the API report of each package and the error catalogue, generated and checked |
| `docs/` | designs, the decision register (`docs/decisions/README.md`), plans, specs, evaluations, the factory's rules |

## Build and check

Node 22.18 or later and pnpm (`corepack enable`). At the root:

```sh
pnpm install
pnpm build                  # every package's dist: typecheck, the docs examples, the template and the dist checks read it
pnpm typecheck && pnpm lint && pnpm test
pnpm api-report:check       # the public API did not change by accident; `pnpm api-report` rewrites api/*.api.md
pnpm api-members --examples # every public member (namespaces' and the kit's included) and the blocks in their comments
pnpm error-catalogue:check  # api/errors.md matches the error definitions
pnpm docs:examples          # every `ts example` block of the docs site and the package READMEs type-checks, and every
                            # member's example in the packages' comments (against the source)
pnpm docs:build             # the site, with its reference pages, llms.txt and .md pages
pnpm plan-graph             # after editing docs/plans/2026-12-11-rebuild-plan.md
pnpm dist-smoke && pnpm create-smoke  # the built packages, once at the end of the work
```

`pnpm test` needs no database; with `GES_PG_URL` set, the Postgres suites run too (`README.md`, "Development").

## The test loop

The tests and examples read every workspace package from its source, never `dist/`: each package's `exports`
has an `@causalog/source` condition naming its `src/*.ts`, and the vitest configs turn it on (`vitest.shared.ts`).
So a test run needs no build, before or after an edit.

- **While fixing, run only what the change touches**, in the package's directory, with no build:
  `pnpm exec vitest run src/test/Foo.test.ts -t "<test name>"`. A Postgres file takes a few seconds.
- **The fast profile** cuts the property tests' runs to a tenth: `CAUSALOG_TEST_BUDGET=fast` on a run, or
  `pnpm test:fast` for every package. For iterating only; CI and the full run keep the full budgets.
- **The full suite once**, before pushing: `pnpm test` (with `GES_PG_URL` for a store or SQL change), started in the
  background with a timeout sized to it (the Postgres suite takes about 3 minutes on a warm local server, CI longer).
  End the turn and let its exit wake you; never poll it, sleep or re-run it unchanged. Run it again only if code
  changed since.
- **Build only for what reads `dist/`:** `pnpm typecheck` (other packages' types come from their `.d.ts`), the docs
  examples, `api-report`, and the dist checks at the end.
- **Postgres:** the compose servers (`compose.yaml`) run without fsync. Each run's files clone a template database
  that has PostGIS installed once per server (`packages/postgres/src/test/globalSetup.ts`).

## Rules of the repository

- **A change that ships adds a changeset** (`.changeset/*.md`) naming each package it bumps.
- **The public API is what the reports in `api/` list.** A change to an export changes its report in the same
  pull request. The reports list every namespace member (`Sync.layerHub`) and the kit's (`kit.Command.make`);
  `api/budget.json` caps each package's declarations (`total`), its members (`members`) and each entry's size.
- **Docs code is checked.** A page of the docs site includes code from `examples/` with `<<<`, or writes a block
  as ` ```ts example ` (a whole module, type-checked by `pnpm docs:examples`); a `ts` block that is neither fails
  that check. Write output and pseudo-code as `text`. A package README's ` ```ts example ` blocks are checked
  from the package itself.
- **The guide, the template and `packages/causalog/AGENTS.md` teach one way.** Definitions come from the kit
  (`Model.kit`), ids are named through it (`Id("Tag")`, or `Registry.IdOf<typeof registry, "Tag">` in a type),
  never written as `EventId<"Tag">` by hand nor cast to one (a test fails on one in `docs-site/` or `examples/`).
  Keep the package's `AGENTS.md` true when the API it describes changes; a change to it takes a `create-causalog`
  changeset too, since the template copies it at build time.
- **Names of constructors, layers and services.** A value constructor is `make` (`DraftEventChain.make`,
  `Command.make`); `Registry.define` is the one exception. A new Layer is `layer`, or `layer<Variant>` for a
  variant (`Sqlite.layerDurableObject`, `Sqlite.layerTest`), not `…Live` or `to…`; sync's layers
  follow it too (`PushScheduler.layer`, `Replicator.layer`, `PushWorker.layer`, `Sync.layerHubTrusted`). A service
  key (`Context.Service`, `Context.Reference`, `RpcMiddleware.Service`) is `"causalog/<Name>"` in every package,
  `<Name>` the service's name (`"causalog/EventStore"`, `"causalog/SyncServer"`). A few keys keep a package or
  module qualifier, among them `"causalog/kv/StoreCallLabel"`, `"causalog/api/Ai/Proposals"`,
  `"causalog/alchemy/CommitTokenCell"` and `"causalog/sync/Device"` (and, from before, `"causalog/Queries/ShadowRead"`
  and `"causalog/projector/ReadFreshness"`). A key is never `"@causalog/…"` or a bare
  name (`ServiceKeys.test.ts` fails on one). A key is a run-time identity inside a process, never written to the
  wire or to stored data.
- **Alchemy resources and subpaths.** An Alchemy resource is PascalCase and takes its logical id first
  (`Causalog.Gate("CompanyGate", { model })`, `Causalog.StoreSchema("events", { model, url })`); its name is a value
  (the constructor) and a type (the resource). The id is stack state: never change an example's deployed id. A
  subpath is lowercase (`causalog/store`, `@causalog/testing/store`), except in `@causalog/alchemy`, which follows
  Alchemy's PascalCase subpaths (`alchemy/State`, `@alchemy.run/cloudflare/Access`): `@causalog/alchemy/Cloudflare`
  and `@causalog/alchemy/Aws`. A new subpath of that package is named the same way, after the cloud it binds.
- **Vocabulary and decisions.** Words are the ones `docs/decisions/2026-12-domains-and-vocabulary.md` decided; a
  design choice cites its `DR-<n>` from the register. Comments that ship (JSDoc in `packages/*/src`) say what the
  code does for a user, without plan or todo ids.
- **No RouteLab domain** in code, tests or docs (DR-17): examples use the library or the shipping company.
- **The old name** (`graph-eventstore`) appears only in history (`docs/`, `packages/*/docs/history/`); a test
  fails on it in shipped text.
- **Factory work** follows `docs/factory/criteria.md` and tests the way `docs/factory/implement.md` says: an issue's completion criteria are the verdict, and an
  implementation may only remove `.fails` and the `// @ts-expect-error #n: not built yet` markers from its
  criteria tests (every marker goes with `.fails`).
