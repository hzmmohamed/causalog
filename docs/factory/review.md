# The review standard

**Status:** version 2, 2026-12-22 (version 1, 2026-12-16, before the first reviewed factory PR) · **Verdict schema:**
[`verdict.schema.json`](verdict.schema.json) · **Risk floor:** [`risk.md`](risk.md) · **Why:**
[`docs/research/2026-12-15-software-factory.md`](../research/2026-12-15-software-factory.md) §4.2 steps 5 and 6,
§3.2, §4.3, and Fractal's [`docs/review.md`](https://github.com/compoundingtech/fractal/blob/main/docs/review.md)

A factory pull request is merged on a reviewer's verdict, not on its implementer's report. The implementer says
"ready"; the criteria (`criteria-check`) and this review decide. The reviewer reads the change against this
standard and posts one verdict, `GO` or `CHANGES`, as a JSON comment bound to the head it read.

This file is one of the factory's rules: a change to it is high risk and merged by the owner.

## Who reviews

- **A fresh context.** The reviewer is a new thread that never saw the implementer's conversation, plan or
  reasoning. It gets the inputs below and nothing else. The thread that wrote the change never reviews it.
- **The same model is allowed.** The owner decided (2026-12-16) that the reviewer is Claude in a fresh context, not a
  second model family. Nothing here assumes a different model. The verdict records the reviewer's model and
  harness, and the implementer's model when known, so the weekly numbers (§4.3) can later tell whether a second
  family would catch more.
- **One reviewer at a time** (§4.4), and **one verdict per head SHA**. Asked again for a head that already has a
  verdict, the reviewer points to it and stops.

## What the reviewer reads

1. **The diff,** whole, at the head SHA: `gh pr diff <n>`, or `git diff <base>...<head>`. Generated files (API
   reports, recorded traffic, lockfiles) may be skimmed; anything skimmed or skipped goes in `not_read` with the
   reason.
2. **The criteria block** of every issue the pull request closes, from the issue. Compare the digest that
   `criteria-check` prints with the approved block's ([criteria.md](criteria.md), "Where the rules come from").
   A digest that differs from the approved one is a blocking finding.
3. **The `criteria-check` table** of the head's run (the job summary, or the table the implementer's report pastes),
   and the state of every required check at the head.
4. **The brief** (`docs/plans/threads/<milestone>/…`): its "Done when", "Files likely touched", out-of-scope list
   and defaults; and the plan entry and the `DR-` decisions it names.
5. **The risk floor:** the output of `scripts/factory-risk.ts` for the head, rules from the base ([risk.md](risk.md)).

The implementer's summary, its claims about what it tested, and its "ready" are not evidence. Read the code and
the results.

### Before the review starts

- **The review does not wait for CI.** Start reading when the pull request opens, while its checks run. Do not poll
  `gh pr checks` or `gh run`, and do not re-run what CI runs: about 40% of the reviewers' tool time in the first
  three batches went to both. A red or pending check is never a finding: a red one is the implementer's to fix and
  is not a review round. Read the `criteria-check` table if it is there. The merge step, not the reviewer, waits
  for green checks.
- **Running tests yourself** (item 2's "run it on the base", a doubt about a case): run the one file, by name, with
  no build (`pnpm exec vitest run <file> -t "<name>"`; the tests read the packages' source), as
  [implement.md](implement.md) says. CI's results at the head stand for the full suite: do not re-run it.
- No verdict exists for this head SHA.

## The GO checklist

Each item becomes an entry of `checklist` in the verdict, `pass`, `fail` or `n/a`, with a note for `fail` and
`n/a`. A GO needs every item `pass` or `n/a` and no blocking finding.

1. **`criteria_tests`: each criteria test does what its `asserts` line says.** Read every `fail_to_pass` and
   `guards` test against its `asserts` line: the setup, the numbers, the outcome it checks. It asserts observable
   behaviour, not mechanism (§3.2 item 3). An example test uses the two parameter sets the block names (item 4).
   A test that checks less than its `asserts` line, or something else, fails this item even when it is green.
2. **`fail_without_change`: each new test would fail without the change.** For each criteria test, name the line
   of the implementation whose reversal makes it fail, or confirm that the base run (the criteria PR's `.fails`
   result) failed for the reason the test claims: an assertion on the behaviour, not a missing import, a typo or a
   timeout. A `.fails` test passes for any throw, so `criteria-check` cannot tell these apart; the reviewer can.
   When reading is not enough, run the test against the base (check the base out, copy the test file in, run it).
   One exception: a test marked `// @ts-expect-error #n: not built yet` fails on the base at the missing API, by
   design ([criteria.md](criteria.md), the flow's step 2). There, "fails at the marker" is the expected reason. Read
   its assertions against the `asserts` line instead, and in the implementation PR check them as above.
   **On a criteria PR, simulate both implementations** (the reviews that did found the most valuable defects of
   the first three batches, #453, #464 and #471, which reading alone missed). On a scratch branch, remove `.fails`
   and the markers, and add the smallest stub of the missing API that type-checks. Then:
   - a stub that does nothing fails each test for its `asserts` reason;
   - a plausible wrong implementation fails at least one test, preferably the bug the issue names;
   - the tests type-check with the markers gone. #411 got a GO, and its tests failed typecheck once #241's
     implementation removed the markers (#419).
   Name the wrong implementation in the note.
3. **`guards_untouched`: nothing that guards the change was weakened.** No guard or `laws` file edited. No test of
   the base deleted, skipped, made `.fails` or `todo`, or loosened: a weaker assertion, a wider tolerance, a longer
   timeout, a snapshot rewritten to match, `expect.soft`, a retry. No check weakened either: lint rules turned off,
   `@ts-expect-error`, `as any` or `!` to silence the type checker, files excluded from a `vitest.config`, a root
   script changed so a check runs less. `retire` entries must match the tests the diff actually renames, each for
   its stated reason. A flaky test is never waived by assumption: one that passed only on retry blocks until it is
   explained.
4. **`scope`: the diff stays in its lane.** Every path is within the block's `scope` and the brief's likely files,
   or the deviation is explained in the PR body and is necessary. Nothing on the block's `out_of_scope` list or the
   brief's is done. No drive-by refactor, rename or reformat of code the issue does not need. A path a follow-on
   amendment added ([questions.md](questions.md), "Not asked") carries only the rename, move or removal that
   the amendment names.
5. **`plan_done_in`: the plan records the work.** When the brief names a plan entry
   (`docs/plans/2026-12-11-rebuild-plan.md`), it gains its `**Done in PRnn:**` line saying what landed and what
   did not; the thread's progress row is set when the milestone keeps one. `n/a` for a change with no plan entry.
6. **`api_report`: the API reports match the change.** `api-report:check` is green, so the reports are current.
   Each added export is intended and named in the PR body; an export removed or changed in kind is a removal,
   which the block's `api_report` artefact or a decision must allow. `n/a` when no report changed.
7. **`changesets`: the release notes are right.** Each published package whose behaviour or API changed has a
   changeset with the right bump (a removal is never a patch), and its note says what a user sees, including the
   new names. A docs-, tests- or factory-only change has none. An API report change with no release note needs an
   empty changeset or the `no-changeset` label ([RELEASING.md](../../RELEASING.md)).
8. **`no_owner_decision`: the change takes no decision that is the owner's.** It does not pick between options a
   `decision` issue or `DR-` leaves open, does not change a decided default, and does not quietly decide anything
   a `DR-` would: a wire or stored format, a public name, a new dependency, a security or erasure behaviour. A
   default the brief lists as "recommended, assumed" is allowed when the PR body names it. When the change takes
   such a decision, this item fails with a finding marked `owner: true`.
9. **`new_code_tested`: behaviour beyond the criteria is tested too.** Code paths the change adds that no criterion
   covers (an error branch, an option, a fallback) have tests that would fail without them, by item 2's standard.
   Docs and specs that describe the behaviour say what the code does.

Each item that fails gives at least one finding, with `item` set to it.

## Findings: blocking and nits

Each finding has a file and line at the head (or `null` for the pull request as a whole), a severity, whether it
blocks, and text that says what is wrong and what would make it right.

| Severity | What | Blocks |
|---|---|---|
| `critical` | wrong behaviour; data, ids, stored structure or the wire at risk; a weakened guard | always |
| `major` | a checklist item fails; a test does not prove what it claims; a bug of real reach | always |
| `minor` | a real defect of small reach: a false line in a doc, a missing changeset, an unclear error | always |
| `nit` | naming, wording, a simpler form, style the linter does not catch | never |

A finding is a defect or a missing thing, never a preference stated as a defect. "Consider" is a nit at most.
Suggesting a way to lower the risk (split the change, put it behind a flag, make it additive, make it reversible,
prove the older side tolerates it) is a finding only when the reviewer would otherwise class it higher than the
floor.

## Rounds

- **Round 1** reviews the first head. `GO` ends the review. `CHANGES` lists every blocking finding the reviewer
  can find, so round 2 holds no surprises. Nits are recorded with `blocking: false` in either verdict and never
  cause a round: the implementer may take them in the next push it makes anyway.
- The implementer fixes every blocking finding and pushes. It answers each finding in the PR (fixed, or why not).
- **Round 2 reviews the fix, not the pull request again.** Its inputs are the round-1 verdict, the
  `git range-diff` from the round-1 head, and the files the fix touched. It checks that each round-1 finding is
  fixed and that the fix's own diff meets the checklist. Files the fix did not touch were read in round 1, so they
  need no `not_read` entry. A defect in the fix's diff blocks. In the first three batches, 7 of round 2's 8
  blocking findings were in the fix's diff, and a full re-review took as long as round 1. A smaller model (Sonnet)
  may run round 2.
- **No round 3.** At most two review rounds. If round 2 is `CHANGES`, the implementer may push one more fix, but
  that head goes to the owner instead of the reviewer: the third `CHANGES` would be the owner's to give. The owner
  reads both verdicts and decides: merge, more changes, or close.
- **Once per head SHA.** A verdict binds to `head_sha` and is void when the head moves. A merge needs a `GO` on the
  head being merged. A push that only rebases a reviewed head (`git range-diff` shows no change of content) gets a
  new verdict in the same round, with `rebase_of` set to the reviewed head; the reviewer checks the range-diff and
  the checks, not the whole diff again. The same holds for a push that changes only prose to answer a `minor`
  finding (a doc line, a comment, a changeset's text): the range-diff is the review, and the orchestrator may give
  that verdict, since it did not write the change.

## Risk

The verdict's `risk.floor` is what `factory-risk` printed for the head, with the rules from the base. The reviewer's
`risk.class` is the floor or higher, never lower, with a reason for each step up. Raise it when the diff does
something §4.2's table puts higher than its paths say: a behaviour change across packages, a change to what a
`DR-` decided, a new dependency, a change whose failure would corrupt stored data. A finding marked `owner: true`
makes the class `high`.

## Who merges

The merge is routed by `risk.class`, after green checks and a `GO` on the head being merged.

**Trial lane, ended.** For the first 20 factory pull requests (2026-12-16 to 2026-12-20), the owner acked every
merge. The owner ended the trial with no escapes found. The lanes now are:

| Risk | Who merges |
|---|---|
| **low** | the thread, after green checks and a `GO` |
| **medium** | the thread, after green checks, a `GO` and the owner's one-line ack (acks may be batched) |
| **high** | the owner, after a `GO`, with the recommendation first |

**Current with `main` before the merge.** When `main` gained commits after the head's checks ran, update the
branch (merge `main` into it) and wait for green before merging. An update with no conflict carries the `GO`
over, as a rebase does. #447 merged with checks five hours older than `main`, which had gained #449 meanwhile, and
`main` stayed red for eleven hours until #454.

**A fix for a red `main`** is a pull request whose only purpose is to make `main`'s checks green again. With green
checks and a `GO`, the thread merges it at low or medium risk without an ack, and tells the owner afterwards. Every
other pull request waits on a red `main` anyway.

A `CHANGES` in round 2 goes to the owner at any risk. The owner may move a lane back to the trial rule at any time;
more autonomy per lane is granted only on the weekly numbers (§4.3).

## When unsure

Doubt is never a `GO`.

- **Unsure whether a test would fail without the change:** run it on the base. If that cannot be done, say so in
  a `major` finding on `fail_without_change`.
- **Unsure whether the code is right:** a blocking finding that states the doubt as a question with the case that
  worries you ("what happens when the hub answers no budgets and the chain is 70 deep?"). The implementer answers
  with a test.
- **Unsure whether it is the owner's decision:** treat it as the owner's: a finding marked `owner: true`, the
  item `no_owner_decision` failed, risk high.
- **A criterion that conflicts** with the plan, the spec, a decision or another criterion: a finding marked
  `owner: true` naming it (`criterion Cn conflicts with …`). Neither the reviewer nor the implementer edits it.
- **Could not read something** (too large, binary, timed out): list it in `not_read`. A `GO` with hand-written
  code in `not_read` is not allowed; only generated files may be left unread.

## The verdict comment

One PR comment per verdict, posted with `gh pr comment <n> --body-file <file>`. The comment is:

1. the marker line `<!-- causalog-factory-verdict v1 -->`, alone on the first line;
2. one or two lines for people (the verdict, the round, the risk, the head);
3. a fenced `json` block holding the verdict, valid against [`verdict.schema.json`](verdict.schema.json);
4. optionally, the findings again as a list for reading.

A script finds the verdict by taking the comments whose body starts with the marker and parsing the first ` ```json `
fence after it. The verdict that counts for a merge is the latest one whose `head_sha` is the pull request's
current head. Edits to a posted verdict do not count: a new verdict is a new comment.

Fields, in short (the schema has the detail):

| Field | What |
|---|---|
| `schema` | `1` |
| `verdict` | `GO` or `CHANGES` |
| `pr`, `head_sha`, `round` | the pull request, the full SHA read, `1` or `2`; `rebase_of` for a rebase-only head |
| `issues` | the issues it closes |
| `checklist` | each GO item: `pass`, `fail` or `n/a`, with a note |
| `findings` | `file`, `line`, `severity`, `blocking`, `text`; optionally `item`, `criterion`, `owner` |
| `risk` | `class`, `floor` and `reasons` |
| `not_read` | `path` and `reason` for each thing not read |
| `reviewer` | `model`, `harness`; optionally `thread` and `implementer_model` |

### Example

An illustrative round-2 `GO` on #380, the #350 implementation, with one nit left from round 1 (#380 was merged
before this standard existed; this verdict was not posted):

````markdown
<!-- causalog-factory-verdict v1 -->
**GO** (round 2) on 709904d · risk **high** (floor high: protocol version 8 → 9) · merged by the owner

```json
{
  "schema": 1,
  "verdict": "GO",
  "pr": 380,
  "head_sha": "709904d3aa727f79432153de9a6c95407de14c11",
  "round": 2,
  "issues": [350],
  "checklist": {
    "criteria_tests": { "result": "pass", "note": "C1, C2 and C3 check what their asserts lines say, C1 and C2 with two budget sets; G1 covers both the no-handshake and the version 8 answer" },
    "fail_without_change": { "result": "pass", "note": "C1/C2 fail if drainPending ignores the handshake's budgets (SyncClient.ts:477); C3 fails without the budgets in the handshake answer; base run failed on the chain-size assertions" },
    "guards_untouched": { "result": "pass", "note": "G1 and the laws files unchanged; the renamed window tests match the retire entries" },
    "scope": { "result": "pass" },
    "plan_done_in": { "result": "n/a", "note": "#350 has no plan entry" },
    "api_report": { "result": "pass", "note": "additive: ChainBudgets, ChainBudgetsSchema in causalog/internal" },
    "changesets": { "result": "pass", "note": "causalog, @causalog/sync, @causalog/testing minor" },
    "no_owner_decision": { "result": "pass", "note": "protocol version 9 and the budgets in the answer are what the approved block and DR-21/DR-22 say" },
    "new_code_tested": { "result": "pass" }
  },
  "findings": [
    {
      "file": "packages/sync/src/device/SyncClient.ts",
      "line": 468,
      "severity": "nit",
      "blocking": false,
      "text": "The doc comment says 'an answer without them leaves DR-22's defaults' but the option also overrides them; say both."
    }
  ],
  "risk": {
    "class": "high",
    "floor": "high",
    "reasons": [
      "watch: PROTOCOL_VERSION 8 -> 9 and MINIMUM_PROTOCOL_VERSION 7 -> 8 (factory-risk)",
      "criteria block risk_floor: high (#350)",
      "api report additive (medium)"
    ]
  },
  "not_read": [
    { "path": "packages/sync/src/test/sync-traffic/v9/*.json", "reason": "recorded traffic, generated by the suite" }
  ],
  "reviewer": {
    "model": "claude-opus-5-5",
    "harness": "Claude Code in T3 Code",
    "implementer_model": "claude-opus-5-5"
  },
  "summary": "GO: the criteria tests hold and would fail without the change; one nit left. High risk: protocol version bump."
}
```
````

A round-1 `CHANGES` differs in `verdict`, `round`, at least one finding with `blocking: true`, and the failed
checklist items, for example:

```json
{
  "file": "packages/sync/src/test/SyncClient.test.ts",
  "line": 548,
  "severity": "major",
  "blocking": true,
  "item": "criteria_tests",
  "criterion": "C2",
  "text": "C2 checks the chain count but not that every chain is within depth 3, which its asserts line requires. Assert the depth of each chain the hub received."
}
```

## Running a review

The reviewer thread's brief is short, because this file is the standard:

1. Read this file, then the inputs under "What the reviewer reads".
2. Run `node scripts/factory-risk.ts --base origin/main --head <head> --pr <n>` for the floor (CI prints it too
   once wired).
3. Go through the checklist; write findings as you go, with file and line.
4. Write the verdict JSON, check it against the schema, and post the comment. Report the comment's link and the
   verdict in the thread's last message.

## What this does not do

- **It does not replace the criteria.** A reviewer's `GO` on a pull request whose criteria are weak is still weak;
  criteria are approved by the owner, in batches (§4.3), and sampled by mutation testing later (§3.2 item 7).
- **It does not sign the verdict.** Fractal signs its verdict artefact. Here the comment's author is the account the
  reviewer runs as, which today is the owner's token; a merge script trusts the comment only on the current head.
  Signing, or a separate bot account, is an open item.
- **No script checks the verdict yet.** The schema and the marker are fixed so the merge step can read them; the
  check itself is part of wiring the merge lane. The tests of `scripts/factory-risk.test.ts` check the schema
  against this file's example.
