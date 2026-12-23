---
title: "5. Verify"
---

# 5. Verify

The model gathers the events, commands and queries, and the **rules** the domain must keep. A rule is a condition
on a query's answer that must hold for every event of a tag, after any sequence of commands:

<<< @/../examples/getting-started/src/model.ts#model

`underMerge` declares what happens when two replicas that each ran commands offline merge their events:
`"holds"` (the rule survives any merge) or `"needsCoordination"` (it does not, so the commands that could break it
must run online).

## Checking it

`Verify.model` (from `@causalog/testing`) checks all of it on the memory store: every sequence of commands
up to a depth from a setup, with stale snapshots; pairs of replicas that each ran commands, merged; random walks;
every query's order-independence; and the store's own laws. The setup is written as the commands a client runs:

<<< @/../examples/getting-started/src/model.ts#verify

<<< @/../examples/getting-started/test/verify.test.ts#verify

It fails with a report when something is broken, and the report is written to be read. To see one, make the
mistake `LoanBook` is designed to avoid: decide loans offline.

<<< @/../examples/getting-started/test/verify.test.ts#offline

The report names the rule and draws the counterexample: from a common past (a book and a member), replica A lends
the book, replica B lends it too, and after the merge `LoansOfBook` holds two open loans. On one store the
requirement would have refused the second loan; across a merge nothing can, which is what `needsCoordination`
says. Checked, not proved: the search is bounded by the budget in `verifyOptions`.

In a test suite, run it under Vitest (`@effect/vitest` runs Effects directly); `verify.test.ts` is the example.

Each counterexample is also printed as a [story](./stories): the given events, then each command by value
(`.when(Library.commands.LoanBook, …)`) and what it did. Pasted into a test, it fails the same way, and stays as the
test of the fix.

## Budgets and the seed

How far every part searches is one **budget**: `budget: "small"` (or the value `Verify.budget.small`) for a test
run on every change, `"default"` when none is given, and `"thorough"`, at least `default` in every number, for a
nightly run. Each budget has one group per part, and an option of the same name overrides some of a group:

| Group | What it sizes |
|---|---|
| `search` | the exhaustive search: `depth`, `staleness`, `maxSequences`, `downSets`, `probes` |
| `replicas` | under merge: `count`, `branch`, `maxBranches`, `schedules`, `steps` (and the `transport`) |
| `walks` | the seeded walks: `count`, `length` |
| `orders` | order-independence: `histories`, `maxEvents`, `exhaustiveUpTo`, `samples` |
| `storeLaws` | the store laws: `histories`, `maxEvents` |

`{ budget: "small", search: { depth: 3 } }` is the small budget searching one command deeper. The search's group
is `search`, not `commands`: `commands` is the model's list of commands.

One `seed` drives every sampled part: the walks, the replica schedules, the arrival orders and the store laws'
histories. No other option takes a seed. A failing report ends with the line that replays it:

```text
replay: seed 1, budget small
```

Run again with that seed and that budget to get the same counterexample. When an option overrode a budget group,
the line names the groups, since the seed and the budget alone would not replay the run:

```text
replay: seed 1, budget small, with search, walks overridden
```

Pass the same overrides again (here `search` and `walks`, with the same values) along with the seed and the budget.

## Each part alone

`Verify.model` is the sum of four checks, each callable on its own with the same options, with the same report
types: `Verify.rules` (the rules on one store, and the walks), `Verify.underMerge` (the rules after replicas
merge, and the rule lock), `Verify.orderIndependent` (every query's order-independence) and `Verify.stores` (the
store laws on each store's `layerTest`; see [Store authors](./store-authors)). A test of one rule's merge, say, runs
`Verify.underMerge` and skips the rest. The report starts with the model's warnings from `Model.make` (a query
with no bound, a `reduce` fold no engine but the reference one answers), one line each.

## Glossary of the report

A report names the model, then lists what was done in up to eight sections, always in this order:

- **By construction**: what holds without running. An `exists`, `count` or `list` fold is order-independent by its
  kind; event sets converge because ids are content hashes and append is idempotent.
- **Checked**: what held in every history searched: the always and stable rules on one store, the queries'
  order-independence, the store laws on each store, and the rule lock. Its first line says how far the search went.
- **Under merge**: each always and stable rule after replicas that each ran commands merge their events. A rule
  that does not survive is marked `✗` and fails the run only when it is declared `underMerge: "holds"` (or its
  commands run offline).
- **Reached**: the sometimes rules, and each command's declared events and refusals, with the shortest sequence
  that reaches each.
- **Sampled**: what held in the seeded walks, beyond the exhaustive search's depth.
- **Left out**: what was not looked at and no rule depends on: a command no rule can see, a query no rule reads,
  registry evolution.
- **Assumed**: what the run takes for granted, such as payload values sampled from their schemas.
- **Not done**: what the run could not finish: a search cut short at its budget, a command whose footprint could
  not be probed, a query with no parameters to check it at. A pass means nothing here fails; `allow: { truncated:
  true }` lets a search cut short pass.

Each line has a mark: `✓` held, `✗` broke (or needs coordination), `-` a statement, `⚠` a warning. The last line
is the verdict, and on a failing run the replay line follows it.

Next: [serve the model](./serve).
