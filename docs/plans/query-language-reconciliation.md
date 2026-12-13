# The query-language PRs against the rebuild plan

**Date:** 2026-12-13. **Status:** reconciliation, not a decision. It reads seven open PRs and says where each one
meets [`2026-12-11-rebuild-plan.md`](2026-12-11-rebuild-plan.md).

## Summary

Seven open PRs came out of the query-language study (DR-74) and were not in the rebuild plan when it was cut. The
study (#132) adds DR-74 and the todos QL01–QL07 to milestone 0.3, marked "pulled forward". The other six build on
it: three are documents or internal code (#135 QL01, #138 QL02, #137 QL07), and three change existing 0.3 todos
(#134 does most of T36a, #139 does Q06, #140 does QL05 and changes how footprints are read). All seven merge
cleanly with `main` one by one. Merged in stack order, only #140 conflicts, with #137, in `src/Query.ts`. CI is
green on six; #140 fails lint. On #132's branch the decision register already lists DR-74, DR-30, DR-75, DR-76 and
DR-77 as decided by the owner on 2026-12-13, but `main` does not, and #132's own description still says "do not
merge without the owner's decision on DR-74". So nothing here should merge until the owner confirms those register
entries.

## The PRs

Checks are the required ones (Node 22 and 24, Postgres 16 and 17, docs, pack, type benchmark, changeset,
plan-graph). "Mergeable" is GitHub's answer against each PR's own base.

| PR | Title | Stacked on | Checks | Mergeable | Verdict |
|---|---|---|---|---|---|
| [#132](https://github.com/hzmmohamed/graph-eventstore/pull/132) | A query language for the event DAG (DR-74) | `main` | green | yes (clean) | wait for DR-74 |
| [#134](https://github.com/hzmmohamed/graph-eventstore/pull/134) | T36a: close the intent algebra | #132 | green | yes (clean) | wait for DR-74 |
| [#135](https://github.com/hzmmohamed/graph-eventstore/pull/135) | QL01: reducers as the analysable fold | #132 | green | yes (clean) | needs changes |
| [#138](https://github.com/hzmmohamed/graph-eventstore/pull/138) | QL02: the company's folds as reducers | #135 | green | yes (clean) | wait for DR-74 |
| [#137](https://github.com/hzmmohamed/graph-eventstore/pull/137) | QL07: `Query.describe` prints a GQL pattern | #135 | green | yes (clean) | needs changes |
| [#139](https://github.com/hzmmohamed/graph-eventstore/pull/139) | Q06: fold-state caches at a frontier | #135 | green | yes (clean) | wait for DR-74 |
| [#140](https://github.com/hzmmohamed/graph-eventstore/pull/140) | QL05: sources as templates | #132 | lint fails | yes (unstable) | needs changes |

Each branch also merges cleanly with `main` on its own (`git merge-tree`). Only #140 contains #132's last two
commits (`46ac867`, `ade2390`, the decisions-explained note and DR-30/75/76 decided); the other stacked branches
were cut before them.

## Per PR

### #132: the study (DR-74)

- **What:** documents only. `docs/architecture/query-language.md` (effect-qb, Acadia, a reducer algebra, Cypher and
  GQL, options A–D, recommendation, todos QL01–QL08) and `docs/architecture/query-decisions-explained.md` (DR-75,
  DR-76 and DR-30 explained with examples). In `docs/decisions/README.md` it adds DR-74, DR-75, DR-76 and DR-77 to
  **Decided** (2026-12-13) and moves **DR-30** from Open to Decided. In the plan it adds eight Index rows (QL01,
  QL04, QL02, QL03a, QL07, QL03b, QL06, QL05) and their todo bodies at the end of 0.3, all "pulled forward".
- **Plan todos:** adds QL01–QL07 (QL03 split into QL03a and QL03b; QL08 stays "later" in the study, not in the
  plan). Pulls T36a, Q06, T37 and T38 forward. Deciding DR-30 unblocks T36b. DR-75 removes `rows(handlers)` from
  the fold kinds, so the planned fifth fold kind of `queries.md` §1 goes and Q08 (declared projectors) is the only
  home for handler-written tables. The study's QL03 says the reducers' SQL *is* Q07's accelerator and their intents
  feed Q08. 0.2: none.
- **Status:** green, clean. The register on the branch records owner decisions that `main` does not have; the PR
  body says not to merge without DR-74. Before merging: the owner confirms DR-74 (and DR-30, DR-75, DR-76, DR-77
  as written), and the PR body is updated to match.
- **Depends on DR-74:** it is DR-74.

### #134: T36a, the intent algebra closed

- **What:** `projector/Combine.ts` as a join-semilattice (LWW upsert by max stamp, insert-once by min, delta and
  undo once per event id, a stamped tombstone that a newer write revives, shadow rows); `internal/ModelTable.ts` as
  the reference applier; `projector/CreatingEvent.ts`, the registry check for the creating-event rule. Removes
  `Combine.sequential`, the `Sequential` segment and `Intent.stampGreaterThan`. The emitter keeps its causal delete,
  so its SQL is unchanged; two `it.effect.fails` Postgres cases name T36b.
- **Plan todos:** T36a done in PR #134 (open), except what needs the declaration (key and group validation,
  `-infinity` and touch columns), which moves to T36b with the stored tombstone column. Does not take #135's asks
  (`wins: "earliest"`, `rank`, insert before deltas, `reducers.md` §5.5); those stay open for QL03b, which has a
  fallback. 0.2: none (projector code only; DR-15 keeps it out of every entry point).
- **Status:** green, clean. Nothing to change in the code. Its plan line says "Done in #134"; it should say "(open)"
  until merged, which merging makes moot.
- **Depends on DR-74:** only through its base (#132) and because DR-74 pulled it forward. T36a itself was already a
  0.3 todo.

### #135: QL01, the reducer note

- **What:** documents only. `docs/architecture/reducers.md` (the reducer kit, laws, SQL per store, intents,
  witnesses, the `exclude` anti-join, GQL printouts of the company queries) and the reducer table in `queries.md`
  §1.
- **Plan todos:** QL01 done in PR #135 (open). Feeds T36a (§5.5 asks), Q07 (the SQL per reducer), Q08 and V04.
  0.2: none.
- **Status:** green, clean, but behind #132. The note still **proposes** DR-75, DR-76 and DR-77 (§8.1, the
  preamble), while #132's register now records them as decided, and DR-76 was decided *differently*: no
  `foldVersion`, strict fingerprints, "supersedes `reducers.md` §6.3". Before merging: rebase onto #132's head;
  rewrite §6.3 and §8.1 to DR-76 as decided (drop `foldVersion`; folds whose logic is a function are never
  persisted beyond one process; `list` gains a selector-record form; read tags' revision counts hashed); mark
  DR-75 and DR-77 decided; change `queries.md`'s `rows(handlers)` row from "proposed for removal" to "removed by
  DR-75".
- **Depends on DR-74:** yes.

### #138: QL02, the company's folds as reducers

- **What:** `src/internal/Reducers.ts`, the reducer kit in memory, internal and unexported; and
  `examples/company/test/reducers.test.ts`, which checks the reducer forms against today's folds on 2,000 generated
  histories with late events. Four of six company queries fit, two stay `list`, none needs `reduce`. Two fixes to
  the note's §3.2 (`count`/`sum` carry contributors; `groupBy` keeps unkeyed revokers). Adds `fast-check` to the
  example's devDependencies.
- **Plan todos:** QL02 done in PR #138 (open). It also answers the study's "what would change it" test (more than
  half fit). 0.2: none.
- **Status:** green, clean. Rebase after #135's changes; nothing of its own to change. RouteLab's sample is not
  counted (not in this repository), which the study's done-when mentions.
- **Depends on DR-74:** yes (through #135).

### #137: QL07, `Query.describe`

- **What:** `src/Pattern.ts` prints a query's sources as a Cypher/GQL `MATCH` and its fold as a `RETURN`;
  `Query.describe` on the query kit (no new root export, DR-71's budget unchanged). The Api (`Http.ts`, `Ai.ts`,
  `Rpc.ts`) appends the printout to each exposed query's OpenAPI and MCP description. A test compares every company
  query with the text of `reducers.md` §7.2.
- **Plan todos:** QL07 done in PR #137 (open), **except** "`queries.md` uses the notation", which the PR leaves for
  a follow-up. Touches DX01 in spirit (`inspect` can print sources the same way). 0.2: none directly; it adds two
  lines to `src/Query.ts`.
- **Status:** green, clean. Before merging: the plan line says "Done in QL07:"; it should name #137 and say the
  `queries.md` part is left. When #140 lands, `describe` should read `query.template` when present instead of
  applying `sources` to stand-ins (a follow-up, not a blocker).
- **Depends on DR-74:** yes (through #135; the notation is §5 item 5, recommended, not part of DR-74).

### #139: Q06, fold-state caches

- **What:** `src/FoldCache.ts` (the `FoldCache` port, `FoldCache.memory` LRU, exported as `Queries.FoldCache`);
  `Fold.incremental` on every fold kind; `Queries.run` advancing a cached state from its frontier, with
  `foldCache.outcome` on the span and `graph_eventstore_fold_cache_total{outcome}`. `queries.md` §11.1. A
  conformance contract `foldCacheContract.ts` on memory, SQLite and Postgres; `History.draftsOf` in the testing
  package.
- **Plan todos:** Q06 done in PR #139 (open). Q07 and Q09 then have their dependency. QL03b's "fold caches" part
  becomes "plug the reducer triples into `Fold.incremental`". A store-kept cache is not built (it needs serialisable
  reducer states, QL03b). 0.2: U03 (`watch`) and UI01 (atoms) run queries through `Queries.run`, which this PR
  changes; they should run under a cache in their tests or at least not assume `Queries.run` reads from the start.
- **Status:** green, clean. Consistent with DR-76 as decided (function folds cached in process only). Nothing to
  change.
- **Depends on DR-74:** only through its base (#135) and because DR-74 pulled Q06 forward.

### #140: QL05, sources as templates

- **What:** `sources: { template: (p) => … }` on `Query.make` (`src/SourceTemplate.ts`, a throwing proxy for
  slots); `Footprint.of(query)` and a static `Footprint.of(command)` with zero probes when every read is a
  requirement over a template query (`src/DeclaredReads.ts`, recorded by `Command.make`). The company example's
  three requirement queries become templates. Conformance twins of `OpenLoans` and `LoanCount` (green on Postgres in
  CI). A `template` style in the type benchmark.
- **Plan todos:** QL05 done in PR #140 (open), moved from "later" to 0.3. Changes P03's footprint (probing stays
  for the function form) and gives DX01 footprints without running commands. 0.2: AE12 builds on
  `Command.make`'s requirements, which this PR touches (`src/Command.ts`); U03/UI01 touch `src/Query.ts`.
- **Status:** **red.** Lint fails: `packages/graph-eventstore/bench/types/run.mjs:234`, "Unnecessary escape
  character" (`query\'s` inside a double-quoted string). The non-blocking runtime benchmark also fails, in its
  `run-main.json` step on `main`'s code, not in this PR. Before merging: fix the escape; after #137 merges, rebase
  and resolve the `src/Query.ts` conflict (both add an import beside `foldKit` and change the `Query` kit object:
  keep both).
- **Depends on DR-74:** yes (QL05 was "later" before DR-74).

## Merge order

Merge commits, each after the one before; a stacked PR is retargeted to `main` when its base merges.

1. #132 (after the owner confirms DR-74 and the other register entries).
2. #134 (T36a; independent of the reducer stack).
3. #135 (after its rebase and the DR-75/76/77 edits).
4. #138, #139, #137 (all on #135, independent of each other; #137 after its plan-line fix).
5. #140 last (after the lint fix and the `Query.ts` conflict with #137).

## What the owner must decide

- **DR-74:** confirm that #132's register entry is the decision (fold algebra in 0.3 after a spike, effect-qb for
  projector tables only if QL04 fits, JSONLogic kept, the QL batch pulled forward now).
- **DR-30, DR-75, DR-76, DR-77:** confirm the entries #132 records as decided on 2026-12-13 (they are not on
  `main`).
- **The pull-forward itself:** T36a, Q06, T37 and T38 run now, ahead of 0.1's close; T37 and T38 have no PR yet.
- **The GQL notation** (study §5 item 5, QL07, QL08): recommended, not decided; #137 builds it.

## Files milestone 0.2 also touches

0.2 briefs should warn about rebase conflicts on these:

| File | PRs | 0.2 todos that touch it |
|---|---|---|
| `packages/graph-eventstore/src/Query.ts` | #137, #140 | U03, UI01 (query kit, `sources`) |
| `packages/graph-eventstore/src/Queries.ts` | #139 (`Queries.run` reads from a cached frontier) | U03, UI01; AE12 (requirements run their queries through it, from `Requirement.ts` and `Commands.ts`) |
| `packages/graph-eventstore/src/Fold.ts` | #139 (`Fold.incremental`) | U03, UI01 |
| `packages/graph-eventstore/src/Command.ts` | #140 (records declared reads) | AE12 |
| `packages/graph-eventstore/src/Footprint.ts`, `QueryProbe.ts`, `Filter.ts` | #140 | none planned in 0.2 |
| `packages/graph-eventstore-api/src/{Http,Ai,Rpc}.ts` | #137 | none planned in 0.2 |
| `packages/graph-eventstore/src/projector/*` | #134 | none (T44b replaces sync, not projectors) |

No PR touches `src/Sync*.ts`, `Replicator.ts` or `PushScheduler.ts`, so the sync todos of 0.2 (T12–T14, T44b, V11,
EV02, EV03) do not meet them.
