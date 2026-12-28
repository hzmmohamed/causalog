# Questions the owner can discuss

**Status:** version 1, 2026-12-28 · **Used by:** the orchestrator, when it asks the owner a question, and the
discussion thread it starts when the owner wants to talk a question through · **Why:** a review of the owner's
answers from 16 to 28 December

The owner answered 105 questions in 74 asks, with a median of 4.8 minutes per answer. They took the recommended
option 94 times, and never typed an answer of their own. A median question named four internal ids (`G4k`, `#536`,
`C5`, a file path). Its first sentence said what a delegate had found, not what it changed for a user of causalog.
The answers were quick because they were taken on trust: the owner could not see what the delegate was doing, and
answering the card ended the exchange. Nothing asked them whether they had a question of their own.

These rules make each question readable without the delegate's history. They also let the owner ask about it before
answering. The discussion happens in a thread of its own and ends when the owner decides. Only the decision and its
reason are kept.

## The question card

The orchestrator writes every question to the owner in this order. Ids come last, and the card makes sense without
them.

1. **The question, as a user of causalog would see it.** Say what changes for someone who writes an application with
   the library, or for someone who works on it: "Should the core Worker bundle carry JSON Logic's SQL compiler, 2.2 kB
   more?" It does not open with "G4k (#536)'s dist-smoke check fails".
2. **Where it sits.** Give the roadmap area (the issue's `area:*` label, with its link `/roadmap#<area>`) and the
   issue's kind (`kind:*`). An `area:factory` issue has no card on the roadmap, so it gets no link. Then say in one sentence what the work is doing, without ids: "Renaming JSON Logic's
   exports so the guide teaches one name for each."
3. **Why now.** Say what waits on the answer and what goes on without it: "The rename's pull request waits. Three
   other issues go on."
4. **The options.** Each option is a whole answer, with what it changes and what it costs. The recommendation comes
   first and is marked.
5. **The ids.** Put them in a footer line: the issue, the pull request, the criterion, the file and line, the `DR-`.

The question tool takes at most four options, so a card offers at most three answers. Every question has one more
option: **Talk it through first**. It never appears among the recommendations. In
T3 Code typed text replaces the pick. A typed answer that is a question, not a decision, counts as the same
option, and its text is the discussion's first message.

## Talk it through first

When the owner picks it, the orchestrator:

1. **Starts a discussion thread** with `delegate_task`: role `research`, `isolation: shared`, on the strongest
   model. Its title is the plain-language question from item 1 of the card, beginning `Discuss:`, with no ids. Its
   brief links this file and pastes the context pack (below).
2. **Gives the owner its link** in one line, and then goes on. Every delegate the answer does not affect keeps
   running, and the orchestrator watches what it already watches. The question waits in the discussion thread, not
   in the orchestrator ([orchestrate.md](orchestrate.md), "Never ask while results are pending").
3. **Takes the decision from the thread's report** when it ends, and acts on it as on any answer.
4. **Records the decision** as a comment on the issue: `Decision (owner, <date>): <the answer>. Why: <the owner's
   reason>.` If the decision is an amendment, the comment goes beside the amendment in the issue body. The
   discussion itself is not copied anywhere.

If the discussion changes the question (a new option, or a different issue to ask it on), the report says so. The
orchestrator then asks the new question with a new card, and does not act on the old one.

### The context pack

The orchestrator writes it when it asks the question. It pastes the pack into the brief, so the discussion thread
reads its sources itself and does not depend on the orchestrator's memory.

- The card, as it was asked.
- The issue's number and title, and its criteria block, pasted.
- The criterion or rule the question turns on, quoted.
- The pull request and the lines in question, as `file:line` with the diff hunk pasted.
- Each `DR-<n>` the question cites, with its one-line decision.
- **The delegate threads behind the question**, by thread id: the one that found it, and its reviewer if there is
  one. The discussion thread reads their history with `t3_thread_read` to answer "why did it do that?".
- What is already decided on the issue: earlier amendments and `Decision` comments.

### The discussion thread

It works only for the owner, and only on this question.

- **It changes nothing.** No edits, commits, pushes, labels or comments, on GitHub or elsewhere. It reads files,
  the issue, the pull request and the delegate threads named in the pack. It may run read-only commands, such as
  a `git show`, a `rg`, or one test file run to show a behaviour.
- **It opens with the question in plain words and one paragraph of background:** what the work is, why it got here,
  and what each option does for a user. Then it asks with the question tool. The options are the card's options,
  so the owner can decide at once. The question asks for typed questions: "or type a question below".
- **Every turn ends with the question tool**, so the thread shows as waiting for the owner. When the owner types a
  question, it answers from the sources and asks again. If the answer brings out a better option, it adds that
  option and marks it as new.
- **It answers in the owner's terms.** It leads with what the code does for a user, then explains a term the first
  time it is used, and puts ids last. When it is not sure, it says so and says what would settle the question.
- **It ends when the owner decides.** If the owner picks an option or types a decision, that is the decision. The
  thread's last message is its report, in exactly this shape:

```text
Decision: <the option's label, or the owner's own words>
Why: <the owner's reason, in one or two lines; "owner took the recommendation" if they gave none>
Question changed: no | yes: <the new question, and why>
```

An owner who says "stop" or "later" ends it too. The report then reads `Decision: none (deferred)`, and the
orchestrator asks the question again in its next batch.

## Example

The card asked at 14:56 on 2026-12-27, as it was:

```text
G4k (#536, JSON Logic's names) is built, but the dist-smoke check fails. The new `JsonLogic` namespace object
can't be tree-shaken by esbuild, so the core's Worker bundle now carries JSON Logic's SQL compiler. That's 2.2 kB
gzip, which puts the core 0.1 kB over its 56.8 kB budget (56.9 kB). Every fix touches files outside the block's
scope. Which way?
```

Its options were "Add a JsonLogic subpath (Recommended)" and "Raise the Worker budget". The owner took the
recommendation four minutes later. The same question under these rules:

```text
Should every Worker that uses causalog carry JSON Logic's SQL compiler, 2.2 kB more, even if it never uses
JSON Logic?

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
