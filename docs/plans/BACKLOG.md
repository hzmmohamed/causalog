# The backlog

**Since 2026-12-15 the backlog is GitHub issues.** Start at the pinned issue
[**Backlog: resume here**](https://github.com/hzmmohamed/causalog/issues/358): it lists what to do first,
the owner's actions and decisions, and per milestone the todos with no open dependency.

## What is where

| What | Where |
|---|---|
| Every open todo of 0.3, 0.4, later and the RouteLab migration | one issue each, label `todo`, titled `<id> · <goal>`, in its milestone |
| The public-API critique's ten groups (151 ideas, each a checklist item) | issues `API G1` to `API G10`, labels `todo` and `api`, milestone **API clean-up** (G1 in **First publish**) |
| Owner decisions still open | label `decision`: the register's DR- items and the five API choices that gate groups 3, 4 and 6 |
| Owner actions (npm, trusted publishing, branch protection) | label `owner-action`, milestone **First publish** |
| Found in review, owner not settled yet | label `needs-triage` |
| Detail, scope, files, dependencies | still this folder: [`2026-12-11-rebuild-plan.md`](2026-12-11-rebuild-plan.md) and the critique in [`../evaluation/2026-12-15-public-api-critique.md`](../evaluation/2026-12-15-public-api-critique.md) |

Dependencies are GitHub "blocked by" links, and each issue's body lists them (✓ = already merged).

## Rules

- **An issue's state is the todo's status.** The PR that finishes a todo says `Closes #n`, and, as before, updates
  the plan in the same PR (`scripts/plan-graph.ts` still checks the plan).
- **The plan wins** over an issue's text where they differ; each todo issue carries a snapshot of its plan entry
  taken on 2026-12-15, and the snapshot is not kept up to date.
- A new todo goes into the plan and gets an issue in the same PR; a decision lands in
  [`../decisions/README.md`](../decisions/README.md) and closes its issue.
- Milestones keep their PR briefs in `threads/<milestone>/` when they start: 0.3's are in
  [`threads/0.3/`](threads/0.3/README.md), with the owner's decision card for DR-31 to DR-34.
