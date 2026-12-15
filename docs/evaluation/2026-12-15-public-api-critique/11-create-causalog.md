# create-causalog

Read at `bfffa9d5`. `packages/create-causalog` (0.1.0): a bin (`src/cli.ts`, 41 lines; `src/create.ts`, 49 lines)
and a template generated at build time from `examples/getting-started` (`template.ts`). It has no library
exports. It was run twice into a scratch directory (offline; no install), and `scripts/create-smoke.ts` was read
for how CI drives it.

## What works

- **The template is the guide's code, byte for byte.** `template.ts` copies `examples/getting-started` (minus
  `src/first.ts` and two tests), strips the `// #region` markers and rewrites `docs-site/guide/<page>.md` in
  comments to the published URL. The docs site includes the same files with `<<<`. One source feeds the example,
  the guide and the template, and CI installs the scaffold from tarballs and runs its `test` and `typecheck`
  (`scripts/create-smoke.ts`). A newcomer cannot be handed code that does not compile.
- **Every generated file's first line names the guide page that explains it**
  (`// Step 2 of the guide (https://hzmmohamed.github.io/causalog/guide/events): …`).
- **The closing message says what to run**: `cd`, install, `test`, `typecheck`, and the guide's URL, with the
  package manager detected.
- **The first file a user opens is the good part of the API**: `src/events.ts`, 33 lines of `Registry.define`.

## What does not

1. **One template, and it is the end state.** The scaffold is the finished guide: nine source files and six tests
   of a library that lends books, depending on `@causalog/postgres`, `@effect/sql-pg`, `pg`, `@causalog/api` and
   `@causalog/atom`. There is no `--template` (memory only, SQLite on one machine, a Cloudflare Worker), although
   the release note's 0.1 promise is "the case, on one machine" (DR-G) and SQLite is that machine's store.
   `npm create causalog sqlite` makes a folder *named* `sqlite` with the Postgres project in it.
2. **"Replace its domain with yours, one file at a time" is the whole onboarding.** The generated README (31
   lines) is a table of files and four commands. A human who wants their own model must delete a library of
   books from nine files in the right order; nothing says which file to start with or what breaks while the
   others still mention `BookAdded`.
3. **Nothing in the project is addressed to a coding agent.** No `AGENTS.md`, `CLAUDE.md` or `llms.txt` is
   generated (checked in both scaffolds). An agent dropped into the folder learns the API from nine example
   files and from `node_modules/causalog/dist/*.d.ts`, whose JSDoc has an example on 2% of exports
   (`12-docs-and-agent-facing.md`). This is the one place where a page of instructions costs nothing and is read
   by every agent that ever touches a causalog project. Effect ships exactly that (`AGENTS.md` and `ai-docs/` in
   the npm package, `research-notes.md` S2).
4. **No flags beyond `--help`.** No `--yes`, no package-manager override, no `--no-git`, no `--store`. The folder
   must be new or empty. Fine for 0.1; worth saying in the README so nobody looks for them.
5. **The scaffold's `typecheck` is `tsc`, the repository's is `tsgo`.** Not wrong, but the type-cost numbers the
   docs quote are tsgo's; a large model will feel slower in the scaffold than the docs suggest.
6. **`src/first.ts` is left out**, so the guide's step 1 ("a first program, to check the install") has no file in
   the scaffold; the README's file table starts at step 2.

## Proposed shape

**An `AGENTS.md` in every scaffold (CC-1).** Generated from one source in the repository (the same text serves
`packages/causalog/AGENTS.md`, see DX-1):

```md
# Working in this project (for coding agents)

This project uses causalog 0.1 on Effect 4.2. Effect 4 differs from Effect 3: read
node_modules/effect/AGENTS.md before writing Effect code.

## Where things are
src/events.ts    the events (Registry.define). Change events here first.
src/commands.ts  the kit (Model.kit), queries a requirement reads, requirements, commands
src/queries.ts   the other queries
src/model.ts     the model (Model.make) and its rules
src/api.ts       what is exposed (Api.make)

## Rules of the API
- Definitions come from the kit: const { Command, Query, Requirement, Filter, Id, refuse } = Model.kit(events).
  Do not import Command, Query or Filter from "causalog".
- A backlink is declared and written as `backlinks`, and read on a stored event as `parents`.
- Several tags in one filter: Filter.tag(["A", "B"]).
- Run with Commands.run(command, input) and Queries.run(query, params); both need a store layer
  (Memory.layer(events)) and commands need an actor (Actor.provide(Actor.test())).
- A refusal is a RequirementFailed whose errorTypeName is the name given to refuse(…).

## Check your work
npm test && npm run typecheck      # Verify.model runs the rules; a failure prints the commands that break one

## Reference
node_modules/causalog/README.md, https://hzmmohamed.github.io/causalog/llms.txt
```

(The "rules" list shrinks as the main document's ideas land; today each line is a trap measured in this
critique.)

**Templates by store (CC-2).** `npm create causalog my-app -- --template memory|sqlite|postgres|worker`, default
`sqlite` (one machine, no server to run), each the same model with a different `database.ts` and dependencies.
The template generator already rewrites files; a template is a list of files to drop and a `database.ts`.

**A starting point that is not a finished library (CC-3).** `--empty` (or the default, with `--example` for
today's): one domain with one event, one `Command.record`, one query, the model, one test, each with a comment
saying what to add next. The lending library stays as the guide's example.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| CC-1 | Generate `AGENTS.md` (and a `CLAUDE.md` that points to it) in every scaffold, from one source shared with the package | S | no | high | 3 |
| CC-2 | `--template memory \| sqlite \| postgres \| worker`; default the single-machine store | M | additive | med | 1 |
| CC-3 | An empty starting model (`--empty`), with "add next" comments; the lending library as `--example` | S | additive | med | 2 |
| CC-4 | The generated README says in which order to replace the files, and lists the absent flags | S | no | high | 2, 4 |
| CC-5 | Keep `src/first.ts` (or drop step 1 from the scaffold's README table) | S | no | high | 6 |
| CC-6 | `--yes`, `--pm`, `--no-git` when a second template exists | S | additive | low | 4 |

## Not verified

- The scaffold was not installed or run here (no network installs); `scripts/create-smoke.ts` does that in CI.
- Whether `npm create causalog@latest` resolves today depends on OA-2 (the npm names), which is the owner's.
