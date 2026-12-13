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

`Verify.model` (from `graph-eventstore-testing`) checks all of it on the memory store: every sequence of commands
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

Next: [serve the model](./serve).
