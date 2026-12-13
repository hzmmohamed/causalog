<!-- One PR per thread brief: docs/plans/threads/0.1/ (the plan's "0.1 PR sequence") or docs/plans/threads/0.2/. -->

**Todos:** <!-- e.g. T05 -->
**Thread file:** <!-- docs/plans/threads/<milestone>/PRnn-….md -->

## What changed

<!-- A few lines: what and why. -->

## Checks run

<!-- Paste the summary line of each. SQL PRs: the Postgres 16 and 17 lines too. -->

- `pnpm install --frozen-lockfile`:
- `pnpm build`:
- `pnpm typecheck`:
- `pnpm lint`:
- `pnpm test`:
- `pnpm plan-graph`:
- Recommended decisions assumed (0.2: the box at the top of the brief):
- Postgres 16 / 17 (SQL PRs):

## Upkeep

- Plan updated (`docs/plans/2026-12-11-rebuild-plan.md`): yes / not needed
- Changeset: yes / empty / `no-changeset` label / not needed (required when `api/*.api.md` changed; see RELEASING.md)
- Progress row in `docs/plans/threads/<milestone>/README.md`: set

## Defaults taken and anything left undone

<!-- Every default taken from the thread file's "Risks and defaults"; out-of-scope defects found. -->
