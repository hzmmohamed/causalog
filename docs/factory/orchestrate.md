# The orchestrator's rules

**Status:** version 4, 2026-12-28 (thread titles in plain words) · **Used by:** the thread that runs the factory: it starts the delegates, talks to
the owner, and merges · **Why:** a review of batches 1 to 3 (2026-12-16 to 2026-12-22), which measured where an
issue's time went

The delegates are fast. A criteria-test writer takes about 10 minutes, an implementation about 24 active minutes,
and a review 8 to 15. CI takes a median of 9.5 minutes. An issue that nothing holds up goes from criteria to merge
in 1.5 to 3 hours. Batch 1's issues took 70 to 90 hours, and #368 and #372 took 8 and 12. The time went to waits:
on the owner, on a limit, on a question asked at the wrong moment. These rules are about the waits.

## Briefs

- A brief links the standard it works under: [implement.md](implement.md) for a thread that writes code,
  [review.md](review.md) for a reviewer, and [criteria.md](criteria.md) ("Drafting a block") for a drafter. It
  pastes the criteria block and names exact files. It does not restate the standard, and does not contradict it:
  #453's brief said to output the verdict, while review.md says to post it. Its reviewer stopped, and the verdict
  waited nine hours.
- A reviewer's brief does not pass on the implementer's claims as facts. If it quotes them, it labels them as
  claims to check.
- Model: round-2 reviews, and pull requests of under about 50 changed lines, may run on Sonnet. Criteria-test
  writers, implementers and round-1 reviews run on the strongest model.

## Thread titles

The owner sees the delegates as a list of titles, and a title is often the only thing they read. On 2026-12-28
the list read `#537 G6f implementation`, `Review #602 round 2 (Sonnet)` and `Review #599 (#538 criteria tests)`.
None of them says what the work does, and a review gives only a PR number, so it can't be matched to its issue.

A delegate's title (`delegate_task`'s `title`) is written in this order:

1. **What the work does, in plain words.** Take the issue's title without its codes (the `API G6f ·` prefix and
   the codes in brackets). If what is left is still only code names, say what it changes for a user instead.
   Every thread of one issue uses the same words, so they read as one piece of work in the list.
2. **The stage, after a dash.** Use one of `criteria draft`, `criteria tests`, `build`, `fix`,
   `review of criteria tests`, `review of build`, with `, round 2` when it is one.
3. **The codes last, in brackets.** The plan code and the issue, then the pull request for a review:
   `(G6d #505, PR #602)`.

The model is not in the title. A thread for no issue gets a plain title the same way ("Roadmap page on the docs
site"). A discussion thread's title is set in [discuss.md](discuss.md).

| Was | Is |
|---|---|
| `#537 G6f implementation` | `The store reads: query as a stream, find by id — build (G6f #537)` |
| `Review #602 round 2 (Sonnet)` | `Evolution methods, findings and conformance options — review of build, round 2 (G6d #505, PR #602)` |
| `Review #599 (#538 criteria tests)` | `The actor class and auth providers — review of criteria tests (G6g #538, PR #599)` |

## Questions to the owner

- **Never ask while results are pending.** A question that waits for the owner stops this thread. Before asking,
  handle every delegate result already in, and start every delegate the answer does not affect. At 02:19 on 12-22
  the orchestrator asked whether to merge #454, with #453's review result unread. The answer came at 11:27, and
  #372 lost nine hours.
- **No question for what a rule already answers.** A green fix for a red `main` merges ([review.md](review.md),
  "Who merges"). A low-risk `GO` merges. Say so afterwards.
- **Every question follows [questions.md](questions.md).** It opens with what the answer changes for a user, says
  whether it is a product or a process decision, gives the roadmap area and why it is asked now, puts ids last, and
  offers "Talk it through first" ([discuss.md](discuss.md)). When the owner picks that, or types a question, a
  discussion thread takes the question, and this thread goes on with the rest.
- **Follow-on amendments are not asked** ([questions.md](questions.md), "Not asked"). They go in the digest, with
  the merges a rule allowed, and the owner can undo any line of it.
- **One question per decision, in a batch.** Gather what is open across threads into one ask: amendments, acks for
  medium risk, owner merges. Put the recommendation first.

## Waits

- **CI is the orchestrator's to watch, not a delegate's.** Watch every pull request a delegate opens. On a red
  check, resume the delegate that owns it. On green, paste the `criteria-check` table and start the review, if
  [review.md](review.md)'s "does not wait for CI" has not already started it.
- **Watch every pull request that waits for the owner's merge.** The merge, not the owner's next message, wakes this
  thread. After #447 merged at 00:13, nothing ran until the owner wrote at 01:04.
- **A usage limit gets a scheduled resume.** When a limit stops work, schedule a resume of this thread for the
  reset time, with the state to pick up. A weekly limit on 12-17 at 13:05 reset at 23:00 the next day, and nothing
  ran until the owner wrote on 12-20 at 08:34: 67 idle hours.
- **After a merge that moves or renames exports,** check that `main`'s run on the merge commit is green before the
  next merge, and update the branches of open pull requests that import the moved names. #447 and #449 broke
  `main` together.

## Merges

[review.md](review.md), "Who merges", decides who merges. Before each merge, the branch is current with `main`
(the same section). A merge the permission layer refuses is reported to the owner once, with the pull request,
and the thread goes on with other work. It does not retry the same command. On #464 and #470 the classifier
refused `gh pr merge` five times. A permission rule for that command is the owner's to add.
