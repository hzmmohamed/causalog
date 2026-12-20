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
| `docs-site/` | the docs site (VitePress); `docs-site/reference/` is generated |
| `api/` | the API report of each package and the error catalogue, generated and checked |
| `docs/` | designs, the decision register (`docs/decisions/README.md`), plans, specs, evaluations, the factory's rules |

## Build and check

Node 22.18 or later and pnpm (`corepack enable`). At the root:

```sh
pnpm install
pnpm build                  # every package's dist; the docs examples and the template read it
pnpm typecheck && pnpm lint && pnpm test
pnpm api-report:check       # the public API did not change by accident; `pnpm api-report` rewrites api/*.api.md
pnpm error-catalogue:check  # api/errors.md matches the error definitions
pnpm docs:examples          # every `ts example` block of the docs site and the package READMEs type-checks
pnpm docs:build             # the site, with its reference pages, llms.txt and .md pages
pnpm plan-graph             # after editing docs/plans/2026-12-11-rebuild-plan.md
```

`pnpm test` needs no database; with `GES_PG_URL` set, the Postgres suites run too (`README.md`, "Development").

## Rules of the repository

- **A change that ships adds a changeset** (`.changeset/*.md`) naming each package it bumps.
- **The public API is what the reports in `api/` list.** A change to an export changes its report in the same
  pull request; `api/budget.json` caps each entry's size.
- **Docs code is checked.** A page of the docs site includes code from `examples/` with `<<<`, or writes a block
  as ` ```ts example ` (a whole module, type-checked by `pnpm docs:examples`); a `ts` block that is neither fails
  that check. Write output and pseudo-code as `text`. A package README's ` ```ts example ` blocks are checked
  from the package itself.
- **The guide, the template and `packages/causalog/AGENTS.md` teach one way.** Definitions come from the kit
  (`Model.kit`), ids are named through it (`Id("Tag")`), never written as `EventIdBrand<…>` by hand (a test fails
  on one in `docs-site/` or `examples/`). Keep the package's `AGENTS.md` true when the API it describes changes; a change to it
  takes a `create-causalog` changeset too, since the template copies it at build time.
- **Vocabulary and decisions.** Words are the ones `docs/decisions/2026-12-domains-and-vocabulary.md` decided; a
  design choice cites its `DR-<n>` from the register. Comments that ship (JSDoc in `packages/*/src`) say what the
  code does for a user, without plan or todo ids.
- **No RouteLab domain** in code, tests or docs (DR-17): examples use the library or the shipping company.
- **The old name** (`graph-eventstore`) appears only in history (`docs/`, `packages/*/docs/history/`); a test
  fails on it in shipped text.
- **Factory work** follows `docs/factory/criteria.md`: an issue's completion criteria are the verdict, and an
  implementation may only remove `.fails` and the `// @ts-expect-error #n: not built yet` markers from its
  criteria tests (every marker goes with `.fails`).
