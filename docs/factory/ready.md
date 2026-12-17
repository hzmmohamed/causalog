# The ready-set query

**Checked by:** `scripts/factory-ready.test.ts` · **Why:**
[`docs/research/2026-12-15-software-factory.md`](../research/2026-12-15-software-factory.md) §4.2 step 1 and §4.4

`scripts/factory-ready.ts` says which open issues a factory thread may start now, in the order to start them. It is
step 1 of the loop and is code, not an agent, so the orchestrator's judgment goes into the briefs and not into the
choice.

## Usage

```sh
node scripts/factory-ready.ts                        # a table of the ready issues, and the PR budget
node scripts/factory-ready.ts --why                  # plus a one-line reason for every todo issue that is not ready
node scripts/factory-ready.ts --include-unapproved   # the frontier before the owner approves criteria
node scripts/factory-ready.ts --json [--why]         # for the orchestrator
```

`pnpm factory-ready` runs the same. It needs `gh` signed in, and reads `GITHUB_REPOSITORY` or the repository `gh`
is in (`--repo owner/name` overrides). The tests need no network: `node --test scripts/factory-ready.test.ts`.

## An issue is ready when

1. **It is an open `todo` issue** with none of the labels `decision`, `owner-action`, `on-evidence`, `routelab` or
   `tracking`. Those are the owner's, another repository's, or an index, not a thread's work (the plan's labels).
2. **Every issue it is blocked by is closed** (GitHub's `issues/N/dependencies/blocked_by`). An open blocker that is a
   `decision`, `owner-action` or `on-evidence` issue is named with its label in the reason.
3. **It has the label `criteria: approved` and a criteria block that parses** ([`criteria.md`](criteria.md)).
   `--include-unapproved` drops the approval, so an issue without a block, or with an unapproved one, is listed and
   marked (`unapproved`; `paths unknown` when there is no block). An issue labelled approved whose block is missing or
   malformed is never ready, flag or not.
4. **No open pull request is on it, and none overlaps its paths.**
   - A pull request whose body closes the issue (`Closes #n`) or writes its criteria (`Criteria for #n`) is
     reported as that.
   - The issue's paths are the block's `scope` plus the files of its `fail_to_pass` and `guards`. A pull request's
     paths are its changed files (both names of a rename). A directory glob (`a/**`, `a/*`, or a bare directory) is a
     prefix; other globs match as `criteria-check` matches them. Draft pull requests count.
   - `.changeset/` files never count: each pull request adds a differently named one, and nearly every `scope` lists
     `.changeset/**`. Nor do `docs/plans/2026-12-11-rebuild-plan.md`, `docs/plans/BACKLOG.md` and the progress tables
     `docs/plans/threads/<milestone>/README.md` (the briefs beside them still count): nearly every
     pull request adds its own "Done in" line there, which rebases cleanly, and counting them would let one open
     pull request hold back every other issue.
   - Every overlapping pull request is listed, with the first files, in the reason. Nothing is dropped silently.

An issue with no block has no known paths, so only `--include-unapproved` lets it through, marked `paths unknown`.

## Order

Milestone, then size, then issue number. Milestones go in the backlog's order (`docs/plans/BACKLOG.md`, #358),
matched by title prefix in `MILESTONE_ORDER`: First publish, API clean-up, 0.3, 0.4, Later, on evidence, RouteLab
migration. A milestone not in the list sorts after these, by its number. Then `size: S` < `M` < `L` < no size label,
then the issue number. An issue with no milestone sorts after all of them. The sort is the same for the ready table and for `--why`.

The research (§4.2) also suggests sorting by critical path. That is left out: `plan-graph`'s critical path is the
longest chain of the 0.1 plan's `PRnn` rows, and no open issue carries a `PRnn` or a todo id that maps to them (the
open issues are in later milestones, and their titles and bodies carry no stable id column). Mapping it would mean
reading prose. If the open issues' own blocked-by graph is wanted, the number of issues an issue unblocks is the
cheap substitute, but it is not built.

## The PR budget (§4.4)

Both forms print:

- **factory PRs open: n/6**: open pull requests whose branch starts `factory/`, against a budget of about six, with
  how many of them are criteria pull requests (`Criteria for #n` in the body and no `Closes #n`, as `criteria-check`
  reads them).
- **ready slots: 3 minus the open `factory/*` pull requests that are not criteria pull requests**, never below 0, and
  "start at most": the smaller of the slots and what is left of the budget (a criteria PR uses the budget, not a slot).

The orchestrator takes the first *start at most* rows of the ready table. In `--json` the numbers are
`budget.open`, `budget.limit`, `budget.criteria`, `budget.slots`, and the rows are `ready[]`
(`number`, `title`, `milestone`, `size`, `approved`, `notes`, `paths`, …); `notReady[]` (with `reasons`) comes with `--why`.

## What it does not do

- **It does not start anything, or label, or comment.** It only reads.
- **It does not keep the ready rows from overlapping each other.** Two ready issues may share paths; it compares
  issues with pull requests in flight, not with each other. The orchestrator takes care not to start both (§4.4's hot
  spots: the stores, `SyncProtocol.ts`, `Query.ts` and its neighbours), or the first PR's arrival turns the second
  into a reported overlap on the next run.
- **It does not read the brief's "Files likely touched".** The criteria block's paths are the only source; an issue
  with no block has none.
- **It does not know about wire changes** ("one at a time", §4.4): there is no field for it in the block yet.
- **It does not check the decisions a plan entry names** beyond what GitHub's blocked-by links say. A `decision` that
  is not linked as a blocker is not seen.
- **It does not read blockers in other repositories** (a blocker is matched by number and state as GitHub reports it).
- **It is not in CI.** Wiring it into a workflow (for example a scheduled run that posts the table) is a separate
  change to `.github/`, which is high risk and the owner's to review.
