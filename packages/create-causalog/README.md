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
the `Api` served over HTTP, and a Node server over Postgres, with one test per page. The template is generated
from the guide's tested code (`examples/getting-started`) when this package is built, so it is always the code CI
runs; CI scaffolds it from the packed packages, installs it and runs its tests and type-check
(`scripts/create-smoke.ts`).

The folder must be new or empty; the package is named after it.

MIT licence.
