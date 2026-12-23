---
"create-causalog": minor
---

`npm create causalog <folder> -- --template postgres | memory | sqlite` and `--empty` (CC-2, CC-3). `postgres`
is the default and stays the getting-started guide's end state, file for file. `memory` serves the same project on
the memory store, with no `database.ts`, `migrate.ts` or database packages; `sqlite` serves it on the SQLite store
(`@causalog/sqlite`), in the file `DATABASE_FILE` names, with the schema applied when the server starts and no
migrate step. The three share every source file but the server's, and every test. `--empty` writes one domain with
one event, one `Command.record`, one query, the model, its `Api`, a server on the memory store and one test, each
with a `// Next:` comment; it runs on the memory store only. Each project's README says how its store deploys. An
unknown flag or store now fails, listing the flags.
