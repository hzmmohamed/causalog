# The risk floor

**Status:** rules version 1, 2026-12-16 · **Computed by:** `scripts/factory-risk.ts`, rules in
[`.github/factory-risk.json`](../../.github/factory-risk.json) · **Used by:** [review.md](review.md) ("Risk", "Who
merges") · **Why:** [`docs/research/2026-12-15-software-factory.md`](../research/2026-12-15-software-factory.md)
§4.2 step 6, §4.3

Every factory pull request has a risk class, `low`, `medium` or `high`, and the class decides who merges it. Its
**floor** comes from the diff, by rules a script reads from the base. The reviewer may raise the class above the
floor and never lower it; nor can the pull request: the rules it is judged by are the base's, so a change to the
rules only applies to the pull requests after it (Fractal: "so a change cannot lower its own floor").

## How the floor is computed

The floor is the highest of:

1. **Each changed file's risk.** The first rule in `rules` whose `paths` match the file, and whose `except` does
   not, gives its risk; a file no rule matches gets `default` (`medium`). Order matters: specific high rules come
   first, then tests and docs (low), then runtime code (medium). A rename counts as a deletion and an addition, so
   both paths are classified.
2. **The API reports** (`api_reports`). For each changed `api/*.api.md`, the exports of the base and the head are
   compared, by entry point and name (the first column of each table, under each `` ## `entry` `` heading):
   - an export gone, moved to another entry point, or changed in kind (the second column), or the report deleted:
     a **removal**, `high`;
   - only new exports, or a new report: **additive**, `medium`;
   - the same exports with the same kinds (a source path moved, prose): nothing; the file's own rule (`low`) applies.
3. **Watched values** (`watch`). A file and a regular expression with one capture group: when the captured value
   differs between the base and the head, the entry's risk applies. Today: `PROTOCOL_VERSION` and
   `MINIMUM_PROTOCOL_VERSION` in `SyncProtocol.ts`, so a protocol version bump is high while an editorial change to
   `docs/spec/sync-protocol.md` stays medium.
4. **The criteria blocks.** The `risk_floor` of the block of each issue the pull request closes ([criteria.md](criteria.md)).
   It raises the floor and never lowers it. Only the top-level `risk_floor:` line is read; `criteria-check` validates
   the rest.

## The rules today

Per §4.2's table, checked against the repository's paths on 2026-12-16:

| Risk | Paths and facts |
|---|---|
| **high** | `.github/**` (the workflows, and this rules file itself); `scripts/**` (every script CI runs as a gate, not only `*-check*`); root `package.json`, `pnpm-workspace.yaml`, `.changeset/config.json`, every `vitest.config.*`; `docs/factory/**`, the root `AGENTS.md` and `CLAUDE.md`, `.claude/**` (a package's `AGENTS.md` is documentation it ships: medium, with its package); `docs/decisions/**`; the id format (`docs/spec/event-id.md`, `packages/causalog/src/EventHash.ts`); the Registry (`Registry.ts`, `RegistryDefine.ts`, `EventRegistry.ts`); stored structure (`packages/*/src/**/*Migrat*.ts`, `StoreSchemas.ts`, kv `Layout.ts`, the Postgres and SQLite `Schema.ts`, `StoreSchema.ts`, `SyncTables.ts`, `SyncColumns.ts`, alchemy `StoreSchema.ts`; their tests excepted); an API report removal; a protocol version change |
| **medium** | `packages/**` and `examples/**` otherwise; `docs/spec/**` otherwise; `api/budget.json`, `api/errors.md`; `pnpm-lock.yaml`; anything no rule matches (`compose.yaml`, `.oxlintrc.json`, …); an additive API report change |
| **low** | tests (`**/test/**`, `*.test.ts`, `*.test-d.ts`, `*.test.types.ts`); docs (`docs/**`, `docs-site/**`, `design/**`, root and package `README.md`); changesets; `api/*.api.md` with no export change |

Things §4.2 names that no path rule can see:

- **"Anything a `DR-` decides"** is the reviewer's to spot (`no_owner_decision` in [review.md](review.md)). A
  `decision` issue's own pull request is high through `docs/decisions/**`.
- **"Runtime behaviour in one package"** is medium; a change across several packages is not raised by the script.
  The reviewer raises it when the reach warrants.
- **Test-only changes are low**, because `criteria-check` already fails a lost, skipped or edited test of the base
  for an issue with a block. A test-only pull request with no block relies on the review's `guards_untouched`.

## Running it

```sh
node scripts/factory-risk.ts --base origin/main --head HEAD                 # rules from origin/main
node scripts/factory-risk.ts --base origin/main --head HEAD --pr 380        # plus the closed issues' risk_floor
node scripts/factory-risk.ts --files docs/a.md packages/sync/src/x.ts      # path rules only, working tree's rules
node scripts/factory-risk.ts --base A --head B --rules my-rules.json --json # other rules; machine output
```

- `--base`/`--head` are git refs; the diff is `merge-base(base, head)..head`, the same as `criteria-check`'s. The
  rules come from `git show <base>:.github/factory-risk.json`; when the base has none, it fails and asks for
  `--rules`.
- `--files` classifies the paths given, with the working tree's rules; the API report and watch facts need refs.
- `--criteria-file <issue.md>` (repeatable) reads a block's `risk_floor` from a file; `--pr <n>` reads the pull
  request's body with `gh api`, finds the issues it closes (GitHub's keywords, as `criteria-check` does) and reads
  each one's block. `--risk-floor <level>` raises the floor by hand.
- The output is a table of the files (highest first, with the rule that matched each) and the facts, or under
  `--json` an object `{ floor, rules, files: [{ path, status, risk, rule, why }], facts: [{ kind, subject, risk,
  detail }] }`. It writes `risk=<floor>` to `$GITHUB_OUTPUT` and the table to `$GITHUB_STEP_SUMMARY` when they are
  set.
- Exit 0 whatever the floor; 1 when the rules or a block are malformed; 2 on bad usage.

The script's own tests: `node --test scripts/factory-risk.test.ts`. They also check the verdict schema against
the example in [review.md](review.md).

## In CI (not wired yet)

The job is the same shape as `criteria-check`'s: copy the script from the base
(`git show <base>:scripts/factory-risk.ts`) and run that copy with `--base <base sha> --head <head sha> --pr <n>`,
so a pull request that edits the script or the rules is judged by the old ones. The floor goes to the job summary
and to a `risk: <level>` label, for the review and the merge step to read. A pull request that edits `.github/` is
high anyway, since on `pull_request` the workflow file itself comes from the head.

## Changing the rules

A change to `.github/factory-risk.json`, to this script or to this file is high risk and merged by the owner
(§4.3). Lower a path's risk only on the weekly numbers: a lane whose escape rate is at or below the owner's own
pull requests may earn it.
