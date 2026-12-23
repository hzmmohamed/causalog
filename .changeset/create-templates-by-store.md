---
"create-causalog": minor
---

`npm create causalog <folder> -- --template postgres | memory | sqlite` and `--empty` (CC-2, CC-3). `postgres`
is the default and stays the getting-started guide's end state, file for file. `memory` serves the same project on
the memory store, with no `database.ts`, `migrate.ts` or database packages; `sqlite` serves it on the SQLite store
(`@causalog/sqlite`), in the file `DATABASE_FILE` names, with no migrate step: when its server starts, `src/gate.ts`
runs `Deployment.gate` against the manifest kept at `DEPLOYED_MANIFEST` (no file there is a first deploy), as the
Postgres template's `migrate.ts` does, before the store opens the file and applies the schema (making the manifest's
folder); once the file is open, it keeps the new manifest, written beside the kept one and renamed over it. The three share every source file but their store's own, and every test. `--empty` writes one domain with
one event, one `Command.record`, one query, the model, its `Api`, a server on the memory store and one test, each
with a `// Next:` comment; it runs on the memory store only, and `--empty --template sqlite` (or `postgres`) fails.
Each project's README says how its store deploys. A bare `--` among the arguments is skipped, so
`pnpm dlx create-causalog app -- --template memory` and `npm exec` work. These now fail (exit 1, with the usage),
where the creator ignored them before: an unknown option, a second folder argument, and `--template` with no store
or an unknown one.
