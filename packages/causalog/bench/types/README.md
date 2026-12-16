# Type-cost benchmark (T04, R05)

`gen.mjs` writes one fixture: the synthetic shipping company of
[`docs/architecture/target-api.md`](../../../../docs/architecture/target-api.md) (Identity, HR, Assets, Shipping,
Cases, then Fleet, Depots, Billing, Customs, Routing…) scaled to N tags in D domains with RouteLab's counts (6% of
tags in a root domain, 80% of events with an `actor` backlink to it, 2.1 backlinks a tag, a quarter of the rest
crossing domains, one union in ten, 3–8 payload fields of ten kinds, path agreements on about 17% of tags,
three commands per four tags, one in five deciding (a requirement over a query) and the rest recording a plain fact; RouteLab's registry
itself stays out, DR-17), in one of three definition styles (`chained`: today's `.add`; `literal`: the library's
`Registry.define({...})` (AE02), every tag with its `oneFactPer` — `"content"` with its `actor` backlink, else
`"occurrence"` — and its revisions and rules as methods on the result, its `modules` form a prototype in `styles.ts`;
`classes`: a class per event, prototypes in `styles.ts`) and two forms (`one` registry, or
`modules` per domain with per-tag imports, `compose.ts` from
[`type-cost-harness.md`](../../../../docs/architecture/composable-registries/type-cost-harness.md)), optionally with a
feature file that uses one target-API type per command of the last domain (`shapes.ts`: a 5-tag filter leaf, a
two-hop relation leg, a depth-4 `PathRef`, horizon-aware ghosts, a fold kit, a curried fold, `Model.kit` against free
functions), a domain graph with cycles resolved by seam modules, the parametrised module of composable-registries
§3.3, a revision on one tag in 50 (`rev`), or the type-safety probes. `run.mjs` (`pnpm bench:types` at the root, after `pnpm build`) generates
every fixture under `out/` (ignored by git), checks that it compiles (`tsgo --noEmit`), then checks each scope with
`tsgo --extendedDiagnostics --singleThreaded` three times, keeps the median, and rewrites `results.json` and the
tables of [`RESULTS.md`](RESULTS.md) between its markers; `--quick` makes one run at 100 and 300 events, several
`tsgo` at a time (one per core, or `BENCH_TYPES_JOBS`): it first records the calls a passing run makes, runs them in
parallel, then runs for real on their results, so its timings are noisier than the full run's. It also
measures QL06's effect-qb projector family (`src/test/projector/QbFamily.ts`: `Table.make`, the declaration items,
the typed rows and one write per table, over a floor importing the same modules); `--ql06` runs only that step and
merges it into `results.json`. A full run
takes about forty minutes on a 12th Gen i7-12700H (`tsgo` runs single-threaded; the quick one about eight).

## Every fixture compiles (AE01)

The generated files are written in today's public API, as `examples/company` writes it: `Model.kit(registry)`,
queries with `Filter.tag(tag).tracesTo(id, { via })`, requirements over queries, commands as
`Command.make(name, { … })` with `Id.existing` inputs and `chain.add` (the builder chain left in PR106), and
`Model.make(name, { events, commands: [...], queries })` per domain; `compose.ts` and `styles.ts` import only names
the core exports. Before timing a fixture, `run.mjs` checks it with `tsgo --noEmit`; one that does not compile is
not timed, and the run ends by naming every such fixture with its first errors and exits 1 without writing
`results.json` or `RESULTS.md` (the partial results go to `out/results.partial.json`). CI's `type benchmark` job runs
`--quick` and fails on that; the timings themselves never fail it. Two things are expected not to compile and are
recorded instead of gated: the §3.3 sketch of the parametrised module (`param`), and the whole program of the
`rev` fixture (on a registry with a revised payload no requirement over a query compiles today; `RESULTS.md`).

## Command and model styles

Beside today's API (`builder`), the command files can be written in the shapes of
[`api-ergonomics.md`](../../../../docs/architecture/api-ergonomics.md) (`gen.mjs … cmd=<style>`), over the chained
and literal registries in both forms:

| Style | Commands | Filters | Model |
|---|---|---|---|
| `builder` | `Command.make(name, { description, offline, input, requires, emits, handle })` (since PR106; the builder chain before) | `Filter.tag(tag).tracesTo(id, { via })` | `Model.make(name, { events, commands: [...], queries })` (since PR108; `new CommandRegistry(reg).add(…)` before) |
| `fluent` | as today | as today (the same program as `builder` since PR103) | as today |
| `list` | as today | as today | as today (the same program as `builder` since PR108) |
| `object` | as today (until PR106 the only style with `Command.make`) | fluent | as today (the same program as `builder` since PR108) |
| `record` | as `object`, each plain fact `Command.record(tag, { offline })` (the library's since PR107) | fluent | as today |

Until the library had these shapes, the styles took them from `ergonomics.ts`, a bench-only copy of the part of
the study's sketch (`docs/architecture/api-ergonomics/sketch.ts`) they needed. Each PR of the batch switched its
style to the library and deleted its part of the copy; PR108 deleted the last part, and the file with it:

| Todo (PR) | What it removes from `ergonomics.ts` | Style switched to the library |
|---|---|---|
| AE03 (PR103), done | P3: `PathsTo`, `Leaf`, `Source`, the kit's `Filter` | `fluent` (every style's filters are the library's) |
| AE04 (PR104), done | P4: `Refusal`, `refuse`, `Requirement`, `Required`; the kit's `Query` and `Requirement` (`Answers` stays, over the library's bound requirement, until AE05 gives the handler its answers) | the queries and requirements of every style |
| AE05 (PR105), done | P2: the object form of `Command.make`, `Id.existing` (`record` builds on the library's) | `object` (its commands; its model stays the copy's until AE07) |
| AE06 (PR107), done | P5: `Command.record`, `FactInput`, `FactInputEncoded` | `record` (its commands; its model stays the copy's until AE07) |
| AE07 (PR108), done | P6: `Model.make` from lists | `list` (the same program as `builder`), and every style's model |

Every style is now written in the library's API; `builder`, `fluent`, `list` and `object` are one program.

## Reducer records and effect-qb tables (QL04)

The type budget of [`query-language.md`](../../../../docs/architecture/query-language.md) §2 names two costs that
could grow with a model; four more command styles measure them (`gen.mjs … cmd=<style>`), each today's program
(`builder`) plus something per command, at 100, 300 and 600 events, against the builder row:

| Style | Adds | Over |
|---|---|---|
| `reducers` | one query per plain-fact command, its fold a record of the library's reducers (QL03a): `f.groupBy(parentTag, { [tag]: key }, { latest: f.latest(tag, "id").exclude(revoker, backlink), n: f.count(tag), seen: f.set(tag, "payload.<field>") })`, or `f.all({ any: f.exists(), … })` for a tag with no single-tag backlink; the revoker is a tag of the domain that backlinks to it, where there is one | chained, literal |
| `foldq` | the control: the same queries, sources and question with today's `f.reduce` | chained, literal |
| `qb` | each command's event as an [effect-qb](https://www.npmjs.com/package/effect-qb) projector table, `Table.make(name, { id, stamp, <key>_id per backlink, a column per payload field })`, in `tables<d>.ts`, re-exported by the domain's command file | literal (the tables import nothing of the registry) |
| `qbwrite` | as `qb`, with one `Query.upsert(table, row, ["id"], { stamp })` per table (the projector's write) | literal |

Since QL03a the `reducers` style is written in the library's kit (`Query.make` from `Model.kit`); QL04 measured a
stand-in, `reducers.ts` (deleted by QL03a), whose `groupBy` took a `f.path(tag, key)` and whose selectors were
functions. Each `reducers` fixture also checks `rprobe.ts`: one group query's answer is exactly
`Readonly<Record<Id<parent>, { latest: Option<Id<tag>>; n: number; seen: ReadonlyArray<…> }>>`, and a reducer over a
tag outside the sources, an `exclude` through a backlink that does not point at the reduced tag, a `groupBy` path
through a key that is not a backlink and a missing payload field are errors. effect-qb is a devDependency of this package used
only here; the `qb` fixtures also time every domain's tables alone against a file importing only `Column`,
`Query` and `Table` from it.
