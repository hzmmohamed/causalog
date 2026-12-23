# create-causalog

Creates a new [causalog](https://github.com/hzmmohamed/causalog) project:

```sh
npm create causalog@latest my-app     # or: pnpm create causalog my-app
cd my-app
npm install
npm test                                      # the commands, the queries, the Api and Verify.model, on the memory store
```

The project is the end state of the [getting-started guide](https://hzmmohamed.github.io/causalog/guide/):
a domain (a library that lends books), commands with a requirement, queries, a rule that `Verify.model` checks,
the `Api` served over HTTP, and a Node server over Postgres (or the memory or SQLite store, below), with one test
per page. The template is generated
from the guide's tested code (`examples/getting-started`) when this package is built, so it is always the code CI
runs; CI scaffolds it from the packed packages, installs it and runs its tests and type-check
(`scripts/create-smoke.ts`).

The project also holds an `AGENTS.md` for coding agents (and a `CLAUDE.md` that points to it): a copy of the
`AGENTS.md` the `causalog` package ships, so an agent in the project reads the same rules as one reading
`node_modules/causalog/AGENTS.md`.

The folder must be new or empty; the package is named after it. The flags follow `--` after `npm create` (a
`--` given to `pnpm create`, `pnpm dlx` or `npm exec` is skipped too):

```sh
npm create causalog@latest my-app -- --template sqlite
```

- `--template postgres` (the default): the guide's end state, its server over Postgres, with the migrate step.
- `--template memory`: the same project, its server over the memory store; no database, nothing kept.
- `--template sqlite`: the same project, its server over the SQLite store in one file; when the server starts it
  gates the deploy against the manifest kept at `DEPLOYED_MANIFEST` (`Deployment.gate`, as Postgres's migrate step
  does), then applies the schema.
- `--empty`: one domain with one event, one `Command.record`, one query, the model, its `Api`, a server over the
  memory store and one test, each with a `// Next:` comment saying what to add.

The variants are the files that differ from the guide's, in `stores/<store>/` (and `stores/empty/`), and CI
installs, tests and type-checks each (`scripts/create-smoke.ts`). There is no `--yes`, `--pm` or `--no-git` yet: an unknown option, a second folder, `--template` with no store and
`--empty` with a store other than memory are refused (exit 1), with the usage.

MIT licence.
