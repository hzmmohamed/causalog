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

## Reactions

A [reaction](./reactions) runs later than the event that sets it off, and the faults live in between: another
command may run first. Give `Verify.model` the model's reactions with `reactions`, and the search takes each one
as a step of its own after its event: right after it, and after other commands. It counts as one step of the
depth, and an event is given to a reaction at most twice in a sequence, as a second delivery would. Its command
drafts with a seed derived from the event and the reaction's name, as `Reaction.layer`'s does, so the search, its
replays and the story it prints see the same ids.

```ts example
import { Commands, EventStore, Model, Reaction, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { Verify } from "@causalog/testing"
import { Effect, Schema as S, Stream } from "effect"

const library = Registry.define({
	Lending: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
		BookLoaned: { payload: {}, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: ["book", "member"] },
		BookReturned: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
	},
})
const { Command, Filter, Id, Query, Requirement, Rule, refuse } = Model.kit(library)

const OpenLoans = Query.make("OpenLoans", {
	description: "The open loans of a book.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: OpenLoans,
	holds: (open) => open === 0,
	otherwise: refuse("BookOnLoan", "This book is on loan."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Lends a book with no open loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) => chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: input }),
})

const ReturnBook = Command.make("ReturnBook", {
	description: "Returns a loan.",
	offline: false,
	input: { loan: Id.existing("BookLoaned") },
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: input }),
})

// Lends a book without asking whether it is on loan: only the reaction runs it.
const LendBook = Command.make("LendBook", {
	description: "Lends a book, whatever its loans.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	emits: ["BookLoaned"],
	handle: (input, chain) => chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: input }),
})

// On a return, lends the book to the first other member: it does not ask whether someone borrowed it meanwhile.
export const LendToWaiting = Reaction.make("LendToWaiting", {
	on: Filter.tag("BookReturned"),
	run: (returned) =>
		Effect.gen(function* () {
			const store = yield* EventStore.for(library)
			const loans = Array.from(yield* Stream.runCollect(store.query(Filter.tag("BookLoaned"))))
			const members = Array.from(yield* Stream.runCollect(store.query(Filter.tag("MemberRegistered"))))
			const loan = loans.find((event) => event.id === returned.backlinks.loan)
			const next = members.find((member) => member.id !== loan?.backlinks.member)
			if (loan !== undefined && next !== undefined) yield* Commands.run(LendBook, { book: loan.backlinks.book, member: next.id })
		}),
})

const Lending = Model.make("Lending", {
	events: library,
	commands: [LoanBook, ReturnBook],
	queries: [OpenLoans],
	rules: [Rule.always("OneOpenLoanPerBook", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open <= 1, underMerge: "needsCoordination" })],
})

const setup = Effect.flatMap(EventStore, (store) =>
	store.append(
		DraftEventChain.make(library)
			.add("book", { tag: "BookAdded", payload: { title: "Emma" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
			.add("ann", { tag: "MemberRegistered", payload: { name: "Ann" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
	)
)

// Fails: Mary returns the book, Ann borrows it, then the reaction lends it to Bob as well.
export const check = Verify.model(Lending, { setup, reactions: [LendToWaiting], budget: "small", search: { depth: 3 } })
```

The counterexample's story names the reaction's step with the event that set it off, and its DAG draws a dotted
edge from the reaction's events to that event:

```text
	.when(Lending.commands.ReturnBook, { loan: Story.ref("bl1") })
	.then({ br1: "BookReturned" })
	.when(Lending.commands.LoanBook, { book: Story.ref("ba1"), member: Story.ref("mr3") })
	.then({ bl2: "BookLoaned" })
	.react(LendToWaiting, Story.ref("br1"))
	.then({ bl3: "BookLoaned" })
```

`Story.react(reaction, Story.ref(name))` is the step in a story of your own, asserted with `then`, `refused` or
`conflict` as a `when` is. With reactions, no command is skipped as one no rule reads once a command can set a
reaction off: a reaction's run is code, so what it reads and emits is unknown. The check under merge leaves the
reactions out, and its *Left out* section says so.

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
