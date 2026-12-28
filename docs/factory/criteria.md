# Completion criteria

**Status:** schema version 1, piloted on #350 · **Checked by:** `scripts/criteria-check.ts` (the `criteria-*`
jobs of `.github/workflows/ci.yml`, with `criteria-results.yml`; required through `ci-ok` once the ruleset on `main`
exists, #346) · **Why:**
[`docs/research/2026-12-15-software-factory.md`](../research/2026-12-15-software-factory.md) §3

An issue's completion criteria say, in a form a script reads, what proves the issue done: tests that fail on `main`
and must pass at the pull request's head, tests that must keep passing, files the change must produce, and the
paths it may touch. A thread's own "ready" is a report. The criteria are the verdict.

## The flow

1. **The block goes on the issue.** One fenced `yaml` block whose first key is `criteria:`, under a heading
   `## Completion criteria`. The owner approves it, or writes it when it encodes a decision (§3.3 of the research).
2. **A criteria PR lands the tests.** It adds each `fail_to_pass` test as `it.effect.fails("#n: …")` (or
   `it.fails`), and each `guards` test as an ordinary test. Its body says `Criteria for #n` and does not close the
   issue. vitest passes a `.fails` test only while its body fails, so `main` stays green and CI proves the test
   fails on today's code. The review is reading the `asserts` lines against the tests.
   A test file is type-checked, so a `fail_to_pass` test that uses an API not built yet would break
   `pnpm typecheck`. Put `// @ts-expect-error #n: not built yet` (exactly so, `n` the issue) on its own line
   immediately above each statement that uses the missing API, inside the `fail_to_pass` test. Nowhere else: not
   in a guard (it passes today, so it uses nothing missing), not in another test, not above an import (import the
   module as a namespace and use `Module.newThing` inside the test), and never naming another issue.
   A marked test fails on `main` at the missing API (a `TypeError` at run time), not on its assertions, so CI proves
   less for it: only that the API is missing. Its PR body says which tests are marked. The review reads their
   assertions against the `asserts` lines with extra care, and does not count "fails at the marker" as failing for
   the wrong reason. The assertions run for the first time in the implementation PR.
3. **The implementation PR closes the issue** (`Closes #n`). Its only permitted changes to the criteria tests
   are removing `.fails` and removing the `// @ts-expect-error #n: not built yet` lines. Every marker goes, with
   `.fails`: the API exists now, so the test runs for real (and TypeScript fails an unused `@ts-expect-error`).
   It adds no marker and must not touch a guard.
   A pull request that builds an API another issue's criteria test marks (`#m`) must remove that marker, because
   TypeScript fails an unused `@ts-expect-error`. It removes the marker line alone, leaves that test `.fails`, and
   says so in its body. `criteria-check` allows the removal. That test belongs to #m's criteria, not this PR's, so
   review checks that the diff is that one line. If that test now passes, it is #m's implementation, and the PR
   stops and reports it.
4. **`criteria-check` decides** on each pull request, with the script and its rules taken from the base, and the
   block read from the issue when the job runs.

If a criterion contradicts the plan, the spec, a decision or another criterion, the thread stops and reports
`Needs you: criterion Cn conflicts with …`. It never adapts the test. The owner fixes the block or the test.

### Before the criteria PR is pushed

The writer of the criteria tests checks two things that CI cannot see on a criteria PR:

- **The marked tests type-check once the API exists.** Add a throwaway stub of the missing API on a scratch
  branch, remove the markers, and run `pnpm typecheck`. A marker hides every type error in the statement under it,
  so #241's casts failed only when its implementation removed them (#419).
- **The new tests fit CI's time under load.** Run them once with `CI=1` beside the package's whole suite. A test
  that takes more than a few seconds gets an explicit timeout sized for CI's parallel run. Five timeouts that only
  CI hit needed follow-up pull requests: #410, #426, #431, #458 and #468.

## Drafting a block

A block's mistakes cost the most later. Each one stops a thread halfway, waits on the owner and restarts a
delegate. The first three batches had about 22 amendments, and 8 of 16 implementation threads stopped at least
once. Drafting a block took about 18 minutes. These checks add a few minutes per block and remove most of those
stops.

1. **Check every `asserts` line and guard against `main`.** Read the code path each one describes, and run each
   guard against `main` (a quick version of the test is enough). Eight criteria got `main` wrong: #198 G1, #227 G1,
   #368 C2 and C7, #372 C8, #225's budget, #418's budget, #444 C1.
2. **Take `scope` from a spike, not from a guess.** In a throwaway worktree, make the change roughly, enough to
   compile. Run `pnpm typecheck`, `pnpm api-report`, `pnpm dist-smoke` and the touched packages' tests. `scope` is
   every path that changed, plus its fallout:
   - snapshots;
   - tsconfig `paths`;
   - READMEs and guides that name a moved export;
   - `api/` and `api/errors.md`;
   - the law tests of the moved code;
   - the progress table.
   Write directory globs as narrow as the spike allows, never `packages/causalog/src/**` (it lets only one thread
   run at a time). About ten blocks had to widen their scope mid-work: #368 by 15 paths, #370, #202 and #225
   twice each, #372, #435, #199.
3. **Ask only what has no recommendation.** Write the recommended answer into the block, marked "recommended,
   assumed", and list it as a question only when the options differ in reach or cost. The owner took all 29 and
   all 45 recommendations of batches 2 and 3. A batch with fewer questions is read more closely, and the drafting
   thread is not held for hours.
4. **Split a bundle.** An issue of more than about ten separate items becomes several issues. #365's 20 items took
   407 turns in one thread.
5. **Label the issue and name its ability.** The drafter sets the issue's two labels: one `area:*` (`model`,
   `stores`, `sync`, `projections`, `serverless`, `identity`, `agents`, `publishing`, or `factory` for the
   factory's own work) and one `kind:*` (`ability`, `polish`, `perf`, `tooling`, `docs`). CI, criteria, factory and
   flaky-test work is `area:factory` and `kind:tooling`; an issue of the API clean-up is `kind:polish`. For a
   `kind:ability` issue it also proposes the ability line the issue adds or completes in
   `docs-site/roadmap/abilities.ts`: plain words for a user of the library, no issue codes, and the issue's number
   in the line's `issues`. The owner sees both labels and the line with the criteria batch, and the line lands with
   the issue's implementation. The site's roadmap page reads both (`scripts/roadmap-data.ts`).

## The block

The #350 block, as the first instance:

```yaml
criteria: 1                     # schema version of this block
issue: 350
risk_floor: high                # wire change: the handshake answer gains the budgets; protocol version 9
fail_to_pass:                   # land first, as it.effect.fails("#350: …"), in a criteria PR
  - id: C1
    file: packages/sync/src/test/SyncClient.test.ts
    name: "#350: a device splits chains by the budgets the hub announces, below the defaults"
    asserts: >
      A device on a memory store and a hub in process whose admission budgets are { chainEvents: 50,
      chainDepth: 8 }; the device holds one pending causal chain of 120 events whose depth reaches 20. One
      drainPending with a handshake (handshakeRequest) admits all 120 events (each recorded synced), and every
      chain the hub received has at most 50 events and depth at most 8.
  - id: C2
    file: packages/sync/src/test/SyncClient.test.ts
    name: "#350: a second hub with other budgets is split by its own"
    asserts: >
      The same as C1 with { chainEvents: 7, chainDepth: 3 } and a chain of 30 events whose depth reaches 10:
      all admitted, every chain within 7 and 3. (A second set of numbers, so the limits cannot be hard-coded.)
  - id: C3
    file: packages/sync/src/test/SyncHandshake.test.ts
    name: "#350: the handshake answer carries the hub's admission budgets"
    asserts: >
      Over RPC, a version 9 handshake with a hub configured { chainEvents: 50, chainDepth: 8 } answers those two
      budgets; with a hub given no budgets, DR-22's defaults (2,000 and 64); a version 8 handshake's answer
      carries no budgets (the version 8 shape).
guards:                         # land in the criteria PR as ordinary tests (they pass today); never edited
  - id: G1
    file: packages/sync/src/test/SyncClient.test.ts
    name: "#350: a device that learns no budgets splits by the defaults"
    asserts: >
      A drainPending without a handshake, and one whose handshake answer carries no budgets (a stub answering
      as version 8 does), each send a pending chain of 100 events whose depth reaches 70 as chains within
      ADMISSION_BUDGETS (depth at most 64), all admitted by a hub with the default budgets.
pass_to_pass: all               # every test of the base still runs and passes, unless retired below
retire:                         # base tests the version bump renames or rewrites (window [7, 8] -> [8, 9], DR-21)
  - file: packages/sync/src/test/SyncHandshake.test.ts
    matching: "version [0-9]|minimum: [0-9]|maximum: [0-9]"
    reason: "the protocol window's tests are named by version"
  - file: packages/sync/src/test/SyncRpc.test.ts
    matching: "version [0-9]"
    reason: "the tests of the previous version and of the versions that left the window are named by version"
  - file: packages/sync/src/test/SyncTraffic.test.ts
    matching: "v[0-9]"
    reason: "the recorded traffic's tests are named by version: v7 leaves the window, v9 is recorded"
  - file: packages/sync/src/test/ClockAhead.test.ts
    name: "a version 7 device gets the verdicts without the flag"
    reason: "version 7 leaves the window"
laws:                           # existing suites that must stay green, unmodified
  - packages/sync/src/test/AdmissionChecks.test.ts
  - packages/sync/src/test/DistributedSync.test.ts
  - packages/sync/src/test/SyncFuzz.test.ts
checks: [build, typecheck, lint, test, api-report:check, error-catalogue:check, import-cycles, dist-smoke, plan-graph]
artifacts:
  - protocol_version: 9
    why: "the handshake answer gains the budgets; the window becomes [8, 9]"
  - file: docs/spec/sync-protocol.md
    section: "## 4."
    matches: "budgets"
    why: "section 4 documents the budgets in the handshake answer"
  - file: docs/spec/sync-protocol.md
    matches: "^## 13\\. Version 8, as a version 9 hub answers it"
    why: "section 13 describes the previous version as the new hub answers it"
  - api_report: additive
  - changeset: [causalog, "@causalog/sync"]
scope:                          # a diff outside these paths fails criteria-check
  - packages/sync/**
  - packages/causalog/src/SyncPorts.ts
  - packages/testing/src/sync/**
  - docs/spec/sync-protocol.md
  - docs/architecture/**
  - docs-site/sync.md
  - docs-site/guide/sync.md
  - api/**
  - .changeset/**
out_of_scope:
  - budgets negotiated per device or changed mid-session
  - the parked-events and bytes budgets (a separate issue if the device needs them too)
exit: "If a criterion conflicts with DR-21, DR-22 or the spec, stop and report `Needs you: criterion Cn conflicts with …`; do not edit it."
```

### Keys

| Key | Required | What `criteria-check` does with it |
|---|---|---|
| `criteria` | yes | the schema version: `1` |
| `issue` | yes | must be the number of the issue the block is on |
| `risk_floor` | no | `low`, `medium` or `high`; read by people and, later, the risk rules (§4.2 of the research) |
| `fail_to_pass` | no | tests that fail on `main` and must pass at the head (below) |
| `guards` | no | tests that pass on `main` and must keep passing unchanged (below) |
| `pass_to_pass` | yes | `all`: every test of the base still runs and passes at the head |
| `retire` | no | tests of the base the change may rename, rewrite or remove; each needs a `reason` |
| `laws` | no | test files that must not change in the diff |
| `checks` | no | names of root `package.json` scripts that prove the issue done. CI's other jobs run them; `criteria-check` only checks each name exists |
| `artifacts` | no | files the change must produce (below) |
| `scope` | yes | globs of the paths the diff may touch (`*` within a path segment, `**` across segments) |
| `out_of_scope` | no | prose: what the issue does not ask for |
| `exit` | no | prose: the legitimate exit, repeated from the working rules |

An unknown key is an error, so a misspelt key fails rather than being ignored.

### Fail-to-pass tests and guards

Each entry has `id` (a letter and a number, unique in the block: `C1`, `G1`), `file` (a test file), `name` and
`asserts`.

- `name` is the test's exact title and starts with `#<issue>: `. The test is a direct `it…(` or `test…(` call with
  the title as a string literal: no wrapper such as `schedulerTest(…)`, no `${…}` in the title, no `.each`. The
  script finds `.fails` by reading the source, so it must be able to see the call. A title is unique in its file.
- `asserts` says what the test observes, in prose a reviewer can hold the test to. Assert observable behaviour,
  not mechanism (§3.2 item 3), and use at least two parameter sets for an example (item 4).
- A `fail_to_pass` test is what is broken today. A `guards` test is what the fix must not break, and passes
  today, so it cannot land as `.fails`. #350's G1 is one: a device that learns no budgets keeps splitting by the
  defaults, which is already true.

### Artefacts

Each item is a mapping named by its first key, with an optional `why`:

| Item | Passes when, at the head |
|---|---|
| `protocol_version: N` | `SyncProtocol.ts` declares `PROTOCOL_VERSION = N` and `MINIMUM_PROTOCOL_VERSION = N - 1` (DR-21); `docs/spec/sync-protocol.md` §3 says "The protocol version of this document is **N**" and §12 has a row for N that names `#<issue>` |
| `changeset: [pkg, …]` | a changeset added by the PR bumps each package |
| `api_report: additive` | no export listed in an `api/*.api.md` of the base is gone from it |
| `api_report: unchanged` | no `api/*.api.md` changed |
| `file: path`, `matches: regex` | the file (or, with `section: "## 4."`, the section whose heading starts so, up to the next heading of its level) matches the regular expression (multi-line mode). It must not match on the base, so it proves something new; `new: false` turns that off |

### The YAML subset

The script has no dependencies, so it parses a subset of YAML and fails on anything outside it:

- block mappings and sequences, indented with spaces (no tabs); `- key: value` items;
- plain, `"double-quoted"` (JSON escapes) and `'single-quoted'` scalars; `true`, `false`, `null` and integers;
- one-line flow sequences of scalars: `[a, "b"]`;
- folded (`>`) and literal (`|`) block scalars;
- `#` comments after whitespace.

Quote a value that contains `: `, starts with `@`, `&`, `*`, `!`, `{`, `|`, `>` or a backtick, or should stay a
string though it looks like a number.

## What `criteria-check` checks

**On a criteria PR** (`Criteria for #n` in the body, and no `Closes #n`):

- each `fail_to_pass` test exists at the head, once, marked `.fails` and not skipped, and its result is "passed",
  so its body fails on today's code; a not-built-yet marker in it names `#n`;
- each guard exists at the head as an ordinary test, passes, and has no not-built-yet marker;
- no changed test file has a marker for `#n` outside `#n`'s `fail_to_pass` tests;
- no test of the base is lost (as below), and the diff touches only test files (`*.test.ts`, or under a `test/`
  directory) within `scope`.

**On the implementation PR** (`Closes #n`, or GitHub's other keywords):

- each `fail_to_pass` test is on the base marked `.fails`, with the result "passed" there (its body failed). At the
  head it is not `.fails`, skipped or `.only`, and passes. Its source differs from the base's only by `.fails` and
  the `// @ts-expect-error #n: not built yet` lines (whitespace aside). A marker left, added, or naming another
  issue fails it, and so does a marker removed while the test stays `.fails`;
- each guard is on the base, passes there and at the head, has no marker, and its source did not change;
- no changed test file has a marker for `#n` at the head;
- **pass-to-pass:** every test result of the base (by file and full name) is at the head, and none that passed
  there is failed, skipped or todo at the head, unless `retire` names it. A test of the base made `.fails` fails
  this too (the script reads the changed test files' sources, since vitest reports such a test as passed). The
  results come from vitest's JSON reporter, run on both checkouts;
- the `laws` files did not change, the diff stays within `scope`, every artefact is there, and each `checks` name
  is a root script.

Every issue the PR names is checked. A PR that names no issue with a block passes with a note. A block that does
not parse fails. The output is a table, also written to the job's summary; a thread's report pastes it.

### Where the rules come from

CI checks out the pull request's merge commit. Its first parent is the base. Every job copies
`scripts/criteria-check.ts` from the base (`git show <base>:scripts/criteria-check.ts`) and runs that copy, so a
pull request that changes the script is checked by the old one, and cannot loosen its own check. Four jobs of
`ci.yml`:

- `criteria-plan` runs `plan`; the two result jobs run only when a block applies.
- `criteria-head` builds the head and runs `results` over its suites (Postgres included, as the `postgres` job runs
  them), and runs the head's own tests of the script. The head's code runs here, so its results are data, passed on
  as an artifact.
- `criteria-base` has the base's results: restored from the Actions cache, where `criteria-results.yml` saves them for
  each commit of `main` (`criteria-results-<sha>`), or computed from a checkout of the base when that run has not
  finished. Only the base is checked out.
- `criteria-check` runs `check` on the two files. It runs no code of the head, so nothing the head does can change the
  script or the base's results before the decision. It fails when a job it needs failed.

A flaky failure in `main`'s saved results holds for every pull request on that base: delete the entry
(`gh cache delete criteria-results-<sha>`) and re-run `criteria-results.yml` on that commit. What none of this
guards is the workflow file itself: on `pull_request` it comes from the head, so a pull request that edits
`.github/` is high risk and merged by the owner (research §4.2).

The block itself is read from the issue when the job runs, not from the repository. Anyone who can edit the
issue can change it, including an agent with the owner's token. The `check` output prints a digest of the block,
so a reviewer can compare it with the approved one. Pinning the approved block is an open item (below).

### Running it locally

```sh
node scripts/criteria-check.ts results --out /tmp/head.json                 # in the head checkout
git worktree add /tmp/base origin/main && (cd /tmp/base && pnpm install && pnpm build \
  && node "$OLDPWD/scripts/criteria-check.ts" results --out /tmp/base.json)
node scripts/criteria-check.ts check --body-file pr-body.md --issue-file 350=issue-350.md \
  --base origin/main --head HEAD --base-results /tmp/base.json --head-results /tmp/head.json
```

`--pr <n>` instead of `--body-file` reads the body with `gh api`. Without `--issue-file`, issues are read the same
way. The script's own tests: `node --test scripts/criteria-check.test.ts`.

## What it does not do

- **It does not prove an assertion is strong.** A `.fails` test passes as long as its body throws, for any reason,
  including a mistake in the test. A reviewer still reads each test against its `asserts` line and confirms it
  would catch the mistake it claims to (§3.2 item 6). Mutation testing samples this weekly (item 7; not built).
- **It does not catch flakes.** A test that passed only on retry is a finding (item 8). vitest's JSON does not
  record retries here, and no suite retries today.
- **It reads the source to find `.fails`,** with a small TypeScript scanner (comments, strings, templates and
  regular expressions). A test written through a wrapper is invisible to it, hence the direct-call rule.
- **It does not check where a marker sits within a test.** It finds marker lines by their exact text; that each
  stands above a statement using the missing API is the reviewer's and TypeScript's (an unused
  `@ts-expect-error` is an error, so a marker above a statement that type-checks breaks `pnpm typecheck`). A
  marker naming another issue is never added anywhere in a changed test file: counted per issue and per test, so
  swapping its number or moving it to another test fails too. Removing one is allowed, and review
  checks that it is the marker line alone (see the flow's step 3). A plain `@ts-expect-error` anywhere is
  review's, as before.

## Open items before the next batch

- Pin the approved block (a `criteria: approved` label applied by the owner, with the block's digest in the
  label's comment, or the block copied into the criteria PR), so an edit to the issue after approval fails the
  check.
- A version bump renames the window's tests in four files (#350's `retire`). A wire issue should carry those
  lines from a template, not be rediscovered each time.
