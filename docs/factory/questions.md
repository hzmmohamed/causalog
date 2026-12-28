# Questions to the owner

**Status:** version 1, 2026-12-28 · **Used by:** the orchestrator, for every question it asks the owner and every
amendment it makes without one · **Why:** a review of the owner's answers from 16 to 28 December

The owner answered 105 questions in that time. A median question named four internal ids, and opened with what a
delegate had found ("G4k (#536)'s dist-smoke check fails"), not with what the answer would change. Questions that
shape the product looked the same as questions that only keep work moving. A rename of a public type, a size
budget, and a JSDoc line added to a block's scope all came in one form. In about ten of the 28 amendment
questions, the only path was the obvious one: a file outside the scope that named something the issue renames or
removes.

This file sets how a question is written, which questions are not asked, and how the owner sees and undoes what
went through without one. [discuss.md](discuss.md) covers talking a question through.

## The card

Write every question in this order. A card should make sense with its ids covered.

1. **The question, as a user of causalog would see it.** Say what changes for someone who writes an application with
   the library, or for someone who works on it: "Should the core Worker bundle carry JSON Logic's SQL compiler, 2.2 kB
   more?" Don't open with "G4k (#536)'s dist-smoke check fails".
2. **Product or process.** Every card states, in one word on its own line, which of the two it is:
   - **Product:** a user of causalog would see the answer. That covers behaviour, a public name or entry point, a
     size or speed budget, the wire protocol, and anything a `DR-` decides.
   - **Process:** the answer only changes how the work gets done. That covers a block's scope or tests, a merge,
     and the order of work.

   In a batch, product questions come first.
3. **Where it sits.** Give the roadmap area (the issue's `area:*` label, with its link `/roadmap#<area>`) and the
   issue's kind (`kind:*`). An `area:factory` issue has no card on the roadmap, so it gets no link. Then say in one
   sentence what the work is doing, without ids: "Renaming JSON Logic's exports so the guide teaches one name for
   each."
4. **Why now.** Say what waits on the answer and what goes on without it: "The rename waits. Three other issues go
   on."
5. **The options.** Each option is a whole answer, with what it changes and what it costs. The recommendation comes
   first and is marked.
6. **The ids.** Put them in a footer line: the issue, the pull request, the criterion, the file and line, the `DR-`.

The question tool's chip (its 12-character header) names the area and the subject ("Model: size"), not an id.

**Talk it through first** is always the last option ([discuss.md](discuss.md)). The question tool takes at most
four options, so a card offers at most three answers.

### Plain words

- **No term without its meaning.** Use "the bundler cannot trim it", not "it can't be tree-shaken". Say "a test
  that must stay unchanged", not "a law". "The block's scope (the paths the change may touch)" glosses scope the
  first time a card uses it.
- **A number says what it means:** "56.9 kB, 0.1 kB over the core's size budget", not "56.9 vs 56.8".
- **At most three sentences before the options.** Anything longer goes in the context pack
  ([discuss.md](discuss.md)), where the owner can ask for it.
- **One decision per card.** Asking whether to widen the scope and whether to widen a guard is two cards.

## Not asked: follow-on amendments

An amendment that only follows from what the block already decided is not a question. The orchestrator makes it
and lists it in the digest. An amendment counts as follow-on when all of these hold:

- **It only adds paths to `scope`.** It never changes `fail_to_pass`, `guards`, `laws`, `retire`, `checks` or
  `artefacts`.
- **The path breaks or goes stale only because it names, imports or calls something the block renames, moves or
  removes**, and the change there is that same rename, move or removal. Two examples: `packages/testing/src/index.ts:8`,
  whose JSDoc named the `runConformance` G6d removes, and a test file that builds `Postgres.layer` with the options
  G6c drops.
- **The path is a test, an example, a comment or JSDoc, a docs page, or an import line** in source the block
  already touches.
- **The path is not high risk** ([risk.md](risk.md)): not `scripts/**`, `.github/**`, `docs/factory/**`, a
  `package.json` or a build config.
- **It adds no export, entry point or dependency, and changes no budget or behaviour.**

If any of these fails, or the orchestrator is unsure, it asks. It always asks about a budget, a test made weaker,
a guard or law, and a retire. #538's retire pattern looked mechanical, but it would have freed every test that
refuses a bad token.

The orchestrator writes the amendment into the block the way an owner amendment is written: a comment on the
path saying what it may change, marked follow-on instead of owner amendment:
`- packages/testing/src/index.ts   # its JSDoc names runConformance; JSDoc only (follow-on, 2026-12-28)`. It also
tells the thread that needs it. The reviewer checks each added path under `scope` ([review.md](review.md), item 4): the path carries only the
follow-on change.

## The digest

What went through without a question goes to the owner in a digest. This covers follow-on amendments, merges a
rule allowed ([review.md](review.md), "Who merges"), and green fixes for a red `main`. The digest is not a question.

- **When:** with the next batch of questions, or at the latest once a day while the factory runs.
- **What:** one line each, grouped by roadmap area, with what it changed in plain words first and the ids last:
  "Model: one more file renamed along with JSON Logic's exports (a JSDoc line). #536, amendment 2."
- **How to undo:** the owner names a line ("undo the third"). If its pull request has not merged, the orchestrator
  takes the amendment out, stops the thread that relies on it, and asks the question with a card. If it has merged,
  the orchestrator opens an issue to revert it, and the card asks what should happen instead.

An owner who undoes two follow-on amendments in one week has shown the rule is too wide. The orchestrator then
asks every amendment again until the owner narrows the rule in this file.

## Example

The card asked at 14:56 on 2026-12-27, as it was:

```text
G4k (#536, JSON Logic's names) is built, but the dist-smoke check fails. The new `JsonLogic` namespace object
can't be tree-shaken by esbuild, so the core's Worker bundle now carries JSON Logic's SQL compiler. That's 2.2 kB
gzip, which puts the core 0.1 kB over its 56.8 kB budget (56.9 kB). Every fix touches files outside the block's
scope. Which way?
```

Its options were "Add a JsonLogic subpath (Recommended)" and "Raise the Worker budget". The owner took the
recommendation about five minutes later. The same question under these rules, with the chip "Model: size":

```text
Should every Worker that uses causalog carry JSON Logic's SQL compiler, 2.2 kB more, even if it never uses
JSON Logic?

Product.

Area: model (/roadmap#model) · kind: polish. The work renames JSON Logic's exports, so that the guide teaches one
name for each. The new names come as one object, which the bundler cannot trim, so the compiler comes along.

Why now: the rename waits on this answer. Other issues go on without it.

  1. No: give JSON Logic its own entry point (Recommended). The core imports it from there, and the 2.2 kB goes.
     The package gains a public entry point, with its own API report. The rename's scope grows by four files:
     the package's package.json and build config, and two check scripts.
  2. Yes: raise the core's Worker budget from 56.8 to 56.9 kB. It is one line, but every Worker grows by 2.2 kB.
  3. Talk it through first.

#536 (G4k) · PR #571 · packages/causalog/bench/runtime/budgets.json · dist-smoke
```

Not every amendment question of those days would have gone through. G4h's (#533) was a stale line in the root
`AGENTS.md`, which is high risk, so it would still be asked. G6d's (#505), a JSDoc line in
`packages/testing/src/index.ts`, and G6c's (#504), a test that builds `Postgres.layer` with the options G6c
drops, would have been digest lines.
