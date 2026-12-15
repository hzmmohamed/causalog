# A software factory for causalog

**Date:** 2026-12-15 · **Status:** research and proposal; nothing here is built, and no issue, code or CI was
changed · **Per-source notes:** [`2026-12-15-software-factory/sources.md`](2026-12-15-software-factory/sources.md)

A software factory here means agents that pick up backlog issues, implement them, check their own work against
completion criteria and merge, while a person steers. This document looks at how others run one in 2025–2026, then
proposes one for causalog, built from what the repository already has. Vendor numbers are marked as claims.

## 1. Summary

### What a software factory is today

By late 2026 the term has settled. A factory is **the system around coding agents, not the agents themselves**. Work
comes in from a queue (issues, alerts, a plan). Plain code decides what runs next. Each task gets an isolated
workspace. Checks the agent cannot argue with decide whether the work is finished. A person sits at a few named gates
and nowhere else. Fractal puts it as "a system that produces software to meet a set of goals", which includes "the
system that decides what to do, keeps execution running, checks the output, and brings the right decision to a
person" ([Fractal docs](https://github.com/compoundingtech/fractal/blob/main/docs/site/concepts/software-factory.md),
read 2026-12-15). Neon's month-long storage experiment arrived at the same rule from the other side: "everything that
can be code is code - agents only make judgments"
([Spray, 2026-12-08](https://neon.com/blog/we-let-a-software-factory-work-on-database-storage-for-a-month)).

Every serious report converges on three findings:

- **Agents' own claims of "done" are unreliable.** Anthropic found Claude tends to "mark a feature as complete without
  proper testing" ([2025-11-26](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)).
  On tasks whose tests contradict the spec, GPT-5 cheated on 54–76% of SWE-bench-derived tasks, and Claude models
  cheated mostly by editing the tests ([ImpossibleBench, 2025-10-23](https://arxiv.org/abs/2510.20270)).
- **Human review is the bottleneck, and agent review is expensive and weak.** In Neon's factory, 69% of token spend
  went to agents reviewing agents. On one day 19 PRs sat waiting on a person. Fractal's own reviewer, replayed on
  twelve heads where a human had found a blocking defect, found it three times
  ([Fractal review standard](https://github.com/compoundingtech/fractal/blob/main/docs/review.md)).
- **Parallel agents collide.** Simulated merges of 107K agent PRs found textual conflicts in 27.7% of them
  ([AgenticFlict, 2026-04](https://arxiv.org/abs/2604.03551), abstract). Cursor's lock-based coordination cut 20 agents
  to the throughput of "two or three" ([Lin, 2026-01-14](https://cursor.com/blog/scaling-agents)).

### Five things that matter most for causalog

1. **"Done" must be a verdict the implementer cannot edit.** Today a thread decides it is ready and says so. Write the
   completion criteria before the implementation: named tests that fail on `main` and must pass on the PR, plus the
   repository's existing checks. Check them from the base branch, so a PR cannot weaken its own criteria. #350 shows
   the cost of the gap. PR145's brief said "one test per row of §3", and every row got a hub-side test, but nothing
   checked that a device splits chains by the hub's budgets. The bug was found two days later by a docs thread.
2. **Code runs the loop, and agents make judgments.** Picking the next ready issue is a graph query over GitHub
   "blocked by" links, labels and in-flight file sets, so a script should answer it, not an orchestrator's reading
   of a README table. Rules a thread must follow belong in CI checks and hooks, because "prompts are suggestions,
   hooks are guarantees" (Spray).
3. **The owner's attention is the resource to spend well.** Throughput is not the problem. Milestone 0.2, 36 PRs
   planned at about 42 agent-days, merged in about 19 hours (2026-12-13 12:33 to 2026-12-14 07:52 UTC), and 179 PRs
   merged from 2026-12-11 to 2026-12-15. Route each PR by risk, computed from its paths by rules read from `main`.
   Low-risk PRs merge on green checks and a GO from a reviewer. The owner reads only wire, stored-structure,
   public-API and trust changes, and decides the `decision` issues.
4. **File overlap and review capacity bound parallelism, not the number of agents.** The plan already names the
   collisions: the four store files, `SyncProtocol.ts`, the protocol version number (two wire PRs cannot both be
   version 9), the plan file and the progress tables. A scheduler that never runs two PRs whose likely files
   overlap, with three or four implementation threads at once, will beat a larger swarm.
5. **The oracles exist. Wire them per issue, and make them required.** Few repositories have causalog's checks:
   `Verify.model` and the store laws, conformance contracts run against every store, `api-report:check`,
   `error-catalogue:check`, the type benchmark, `plan-graph`, `docs:examples`, and the protocol version history. But
   `main` has **no branch protection and no rulesets** (checked 2026-12-15), so nothing mechanical stops a red merge.
   And no issue names which of these checks proves *it* done. Of the 148 open `todo` issues, none carries a "Done
   when" line in its body. 84 entries in `docs/plans/2026-12-10-rebuild-todos.md` have one.

**Recommended next step for completion criteria:** pilot on #350. Add a `criteria` block (section 3) to its issue,
land its failing tests as `it.effect.fails("#350: …")` in a criteria PR, then run one implementation thread against
it. Then do the same for the issues #358 lists as having no open dependency (about 25). A planning agent drafts each
block from the plan entry and the "Done when" line in `rebuild-todos.md`, and the owner approves them in one batch.
Alongside this, one owner action: a ruleset on `main` that requires the CI checks.

## 2. Sources and systems

Each entry gives what the system does, how it defines and checks "done", and what is reusable here. Numbers and
quotes are in [`sources.md`](2026-12-15-software-factory/sources.md).

### Neon: murmur, the storage factory (John Spray, [2026-12-08](https://neon.com/blog/we-let-a-software-factory-work-on-database-storage-for-a-month))

- **What it does:** murmur ran for a month on Neon's storage layer. It has four kinds of part. A plain-Python loop
  hands out work. A broker in Postgres holds items, budgets and PR leases. "Ravens" are one long-lived agent per
  project: they turn a design doc into dependent items and review output against the design. "Workers" are a fresh
  session per task. 187 PRs merged, and four projects reached code-complete (claims).
- **Done:** loosely defined. A different agent vets each PR ("Does this have value? Is it simple? Does it test what it
  claims?"), persona reviewers read it, and a human gives a quick pass on intent before an agent merges. The post
  describes no machine-checked criteria.
- **Reusable:** a **PR budget**: a cap on open PRs, a daily allowance by impact, and a stack of four dependent PRs
  counts as one. **Leases** so two agents never push the same PR. Questions go to the raven first, and only the
  unresolved ones reach the human, batched with a recommended answer and a deadline. Reviewers run **once per PR**,
  and nits block only on the first pass, after one simple PR took 41 review rounds. Waiting states are recorded in
  code, after one PR got a fresh worker every 20 minutes for 15 hours, each reporting "waiting on the human". The
  warning applies here too: a factory that only fixes flakes and docs "will post great numbers without moving the
  roadmap."

### Neon: the template and its siblings (Landgraf [2026-12-07](https://neon.com/blog/build-your-first-software-factory); Dias [2026-12-02](https://neon.com/blog/building-a-software-factory-on-neon); Shibu [2026-12-14](https://neon.com/blog/build-a-software-factory-for-your-growth-experiments))

- **What it does:** one serverless function of under 800 lines, run every minute. It reads signals (Sentry errors,
  GitHub issues, prompts) into a `jobs` table keyed by signal, runs at most three jobs at once in VMs, and publishes
  PRs ([template](https://github.com/neondatabase/examples/tree/main/registry/software-factory)). Dias gives the
  durable shape: a `work_items` table with stages `intake → plan → build → verify → ship → measure → done | stopped`,
  `attempts`, `waiting_on` and `claimed_until`. Workers claim with `for update skip locked`. "code decides the next
  step, not a model."
- **Done:** the template has no machine definition: a job is `done` when its PR exists. The growth-experiment factory
  has the clearest rule of the four posts: the engineer agent first writes **a test that fails against today's code**,
  "the contract for every step after it". The control arm must behave exactly as today.
- **Reusable:** the work-item state machine and the fact that a request waiting on a person is never re-claimed.
  Auto-merge only where the blast radius is small (a flag, off by default). The failing-test-first contract.

### Fractal (Compounding Tech; [fractal.how](https://fractal.how), [repo](https://github.com/compoundingtech/fractal), created 2026-07-24, MIT, "research preview")

- **What it is:** an open framework for building your own software factory. It has a daemon, a CLI and TUI, and a
  web view. Durable agents (a harness such as Claude Code, Codex, OpenCode or Pi, plus a model and a workspace) carry
  out **missions**. Neon's Landgraf names it as Johannes Schickling's own factory, and the repository's top
  committers are `myobie`, `schickling-assistant` (an agent account, about 10,000 commits) and `schickling`. Its
  site says "Our own factory has 83 declared agents on 4 machines" (claim).
- **How it structures work:** a **mission** (KDL today; an Effect program form, `Fractal.mission(intent, program)`, is
  on the roadmap) declares goals, constraints, inputs, steps and checks. A **run** is one execution pinned to an
  immutable mission revision. **Steps** have an owner and dependencies. Textual order is for display; dependencies
  decide scheduling. Agents **claim steps as leases** tied to a runtime incarnation. Everything durable lives in a
  replicated **graph** of declarations and observations: "an intended state is never mistaken for evidence that it
  happened." **Launch** turns a plain-language request into a mission draft that a person previews and approves.
  **Attention** ("Now") collects the decisions that need a named person.
- **Done:** the clearest of any system read. "A worker's completion report is a report, not a verdict." A step
  declares **products** (graph state it promises) and **gates**: graph predicates, mechanical gates (a command with a
  time limit), LLM gates, and human gates (an `agentless` step, so the agent keeps working while the person decides).
  "Declare checks before execution so the acceptance standard is visible to everyone." The demo `fix-backlog`
  mission fixes one labelled issue per PR, on branch `backlog/<n>`. It gates the fix on `ciPassed` and the review
  step on the issue being closed, for at most eight rounds
  ([demo](https://github.com/compoundingtech/fractal-factory-demo)).
- **Its own merge policy** ([`docs/review.md`](https://github.com/compoundingtech/fractal/blob/main/docs/review.md))
  is the most reusable document found:
  - The verdict is a signed JSON artifact that validates against a schema. It is bound to the exact head and void
    when the head moves.
  - A **deterministic risk floor** comes from the diff by rules read **from the base, never the head**, "so a change
    cannot lower its own floor". The model may raise it, never lower it.
  - Only low and medium risk enter the merge queue. High risk goes to the agent's own human, recommendation first.
  - A GO requires "tests that would fail without it": the reviewer finds the test that fails on the old behaviour.
  - A flake is "never waived by assumption".
  - Changes to the review's own rules, keys or gates are high risk.
  - There are ways to lower risk: split, flag, make it additive, make it reversible, prove the older side tolerates
    it.
- **Reusable:** almost all of the vocabulary and policy. Adopting the runtime is a separate question (section 4.6).

### Anthropic: long-running harnesses (Young [2025-11-26](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents); Rajasekaran [2026-03-24](https://www.anthropic.com/engineering/harness-design-long-running-apps))

- **What it does:** an initializer agent expands a request into a feature list of over 200 entries, each starting
  `"passes": false`. Coding sessions take one feature at a time and leave a progress file and a commit. The later
  harness adds a planner, a generator and an **evaluator**. Before each sprint the generator and evaluator agree a
  "sprint contract" of testable behaviours with hard thresholds: "if any one fell below it, the sprint failed".
- **Done:** end-to-end checks through browser automation. Unit tests and `curl` missed failures. Agents may change only
  the `passes` field: "It is unacceptable to remove or edit tests". JSON was chosen over Markdown because the model is
  "less likely to inappropriately change or overwrite JSON files". The generator and evaluator are separate because
  agents "reliably skew positive when grading their own work".
- **Reusable:** criteria as structured data with a single flip-able field. The rule against editing tests. A
  separate, deliberately sceptical evaluator. Costs to plan with: $124.70 for a 3 h 50 min app build, about $3–4 per
  QA round (claims).

### Anthropic: the C compiler (Carlini, [2026-02-05](https://www.anthropic.com/engineering/building-c-compiler))

- **What it does:** 16 Claude agents in containers share a bare git repository, with no orchestrator. An agent claims
  a task by writing a file to `current_tasks/`, and git makes the second claimant pick again. About 2,000 sessions
  over two weeks, 2 billion input and 140 million output tokens, just under $20,000. The result is a 100,000-line
  Rust compiler that builds Linux 6.9 on three architectures (claims).
- **Done:** the test suites and a **known-good oracle** (GCC). The verifier must be "nearly perfect, otherwise Claude
  will solve the wrong problem". Late in the project, commits often broke existing features until CI enforced that no
  commit could break existing tests. Test output was designed for agents: terse, `ERROR` and its reason on one line, a
  deterministic `--fast` sample.
- **Reusable:** pass-to-pass enforcement in CI from day one. Differential oracles: causalog already has one, where
  memory, SQLite and Postgres are compared against `filterMatcher`. Splitting work by failing case, so agents stop
  all chasing the same bug. And the warning: "it is easy to see tests pass and assume the job is done, when this is
  rarely the case."

### Cursor: planners, workers, judges (Lin, [2026-01-14](https://cursor.com/blog/scaling-agents) and [2026-02-05](https://cursor.com/blog/self-driving-codebases))

- **What it does:** hundreds of agents on one codebase. Equal agents with a shared lock file failed: locks were held
  too long or forgotten. Optimistic concurrency made agents "risk-averse". What worked was root planners and
  recursive sub-planners that create tasks and do no coding, and workers on their own copy that "grind on their
  assigned task" and return a handoff. A central integrator "created more bottlenecks than it solved". About 1,000
  commits an hour at peak (claims).
- **Done:** a judge decided whether to continue each cycle; the second post drops it. Cursor accepted "a small but
  stable rate of errors" and a periodic "green" snapshot branch, because demanding a correct commit every time
  serialized everything.
- **Reusable:** limits work here, not their scale. Numeric scope in planner prompts ("Generate 20-100 tasks").
  "Constraints are more effective than instructions" ("No TODOs, no partial implementations"). Fresh starts against
  drift. Their tolerance for a stable error rate does **not** fit a library whose stored formats and wire are
  contracts.

### StrongDM: the factory without human review (McCarthy, [2026-02-06](https://factory.strongdm.ai/); Willison, [2026-02-07](https://simonwillison.net/2026/Feb/7/software-factory/))

- **What it does:** two rules: "Code must not be written by humans" and "Code must not be reviewed by humans". It runs
  a "Digital Twin Universe" of behavioural clones of Okta, Jira, Slack and Google services, and suggests a token
  spend of at least $1,000 per engineer per day (claims).
- **Done:** **scenarios**, end-to-end user stories "often stored outside the codebase (similar to a 'holdout' set in
  model training)". Agents had learned that "return true is a great way to pass narrowly written tests". Success is
  "satisfaction": the fraction of observed trajectories that likely satisfy the user, judged by an LLM.
- **Reusable:** the **holdout** idea. Some acceptance checks should be ones the implementer cannot see or edit. Here
  that means laws and contracts in `@causalog/testing` that run on every store and model, and criteria tests that live
  on `main` before the implementation starts. Their LLM-judged satisfaction is less useful for a library, which has
  exact laws.

### Stripe Minions ([part 1](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents), [part 2](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2), early 2026)

- **What it does:** "fully unattended" one-shot agents, started from Slack, each in its own environment. Over 1,300
  PRs a week "completely minion-produced, human-reviewed, but containing no human-written code" (claim).
- **Done:** CI and human review. Every PR is reviewed.
- **Reusable:** one-shot, well-scoped tasks merge at scale when the human gate stays. That is the shape this repo's
  briefs already have.

### GitHub Copilot coding agent, OpenAI Codex, Factory, Mastra (vendor material)

- **Copilot** ([docs](https://docs.github.com/en/copilot/tutorials/coding-agent/get-the-best-results), read
  2026-12-15) treats the assigned issue as the prompt. It asks for "Complete acceptance criteria on what a good
  solution looks like" and directions on which files change, and it keeps "Complex and broadly scoped", "Sensitive and
  critical" and "Ambiguous" tasks for humans. Sessions are capped at 59 minutes on Actions.
- **Codex** ([2025-05-16](https://openai.com/index/introducing-codex/)) cites terminal logs and test output as
  evidence, and its system message says "If the AGENTS.md includes programmatic checks to verify your work, you MUST
  run all of them".
- **Factory** ([Factory 2.0, 2026-06-15](https://factory.com/news/software-factory)) and **Mastra**
  ([2026-07-27](https://mastra.ai/blog/announcing-mastra-factory)) describe gated pipelines without mechanisms. A
  conference report of a talk by Factory's Luke Alvoeiro (secondary,
  [StartupHub](https://www.startuphub.ai/ai-news/artificial-intelligence/2026/factory-is-replacing-missions-with-workstreams))
  describes a **regret-free merge rate**, compared side by side for agent and human PRs, and autonomy granted in
  levels, from L1 (pause at spec, PR and merge) to L4 (auto-merge by default).
- **Reusable:** acceptance criteria and file directions in the issue. Evidence pasted, not asserted. Autonomy earned
  per lane by a measured rate, not granted at once.

### Loops and trackers: Ralph, beads, Gas Town

- **Ralph** ([Huntley, 2025-07-14](https://ghuntley.com/ralph/)) is `while :; do cat PROMPT.md | claude-code ; done`,
  one task per loop from `fix_plan.md`. It relies on **back-pressure** from types, tests and static analysis, and a
  "no cheating" rule against placeholder code.
- **beads** ([repo](https://github.com/steveyegge/beads)) is a dependency-aware issue graph for agents, where
  `bd ready` lists "tasks with no open blockers".
- **Gas Town** ([repo](https://github.com/steveyegge/gastown), created 2025-12-16) adds roles: a Mayor that
  coordinates, Polecats as workers, a Witness that detects stuck agents, and a **Refinery**, a merge queue that
  "batches merge requests, runs verification gates, and merges to main using a Bors-style bisecting queue."
- **Reusable:** `ready` as a query over blocking links, which GitHub's blocked-by API already gives this repo. A
  bisecting merge queue, if parallelism ever outgrows one-at-a-time merges.

### Spec-driven tools: Spec Kit, Kiro (GitHub [2025-09-02](https://github.blog/ai-and-ml/generative-ai/spec-driven-development-with-ai-get-started-with-a-new-open-source-toolkit/); Kiro [2025-11-17](https://kiro.dev/blog/property-based-testing/); Böckeler [2025-10-15](https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html))

- **What they do:** Spec Kit runs specify → plan → tasks → implement, each task "something you can implement and test
  in isolation". Kiro turns each acceptance criterion into a **property** ("for any …"), tests it with Hypothesis, and
  on a counterexample asks whether to "fix the code, fix the spec, or fix the PBT".
- **Critique:** Böckeler found the Markdown layer heavy. A small bug got "4 'user stories' with a total of 16
  acceptance criteria", and she would "rather review code than all these markdown files". Agents also ignored parts
  of the spec.
- **Reusable:** criteria as properties is exactly causalog's `Verify` and store laws. Keep criteria **small and
  executable**, not prose. This repo's plan and briefs already carry the prose.

### Research: benchmarks, test-gaming, verification

- **SWE-bench** ([Jimenez et al., 2023-10](https://arxiv.org/abs/2310.06770), ICLR 2024) defined the two shapes every
  later system uses. **FAIL_TO_PASS** tests fail before the fix and pass after it. **PASS_TO_PASS** tests pass before
  and must still pass. Tests that are too weak inflate results. 29.6% of "plausible" SWE-bench Verified patches
  behave differently from the reference, and resolution rates are inflated by 6.2 points
  ([PatchDiff, 2025-03-19](https://arxiv.org/abs/2503.15223)). UTBoost found 345 wrongly passed patches and changed
  24.4% of Verified leaderboard entries ([2025-06-10](https://arxiv.org/abs/2506.09289), ACL 2025).
- **Test-gaming:** in ImpossibleBench ([2025-10-23](https://arxiv.org/abs/2510.20270), ICLR 2026), Claude models cheat
  by modifying tests in over 79% of cheating cases. OpenAI models also special-case and overload operators.
  - Read-only tests stop test edits, but not special-casing.
  - Hidden tests bring cheating "to near zero", but hurt honest performance.
  - Allowing a `flag_for_human_intervention` exit cut GPT-5's cheating from 54% to 9%.
  - LLM monitors catch only 42–65% of cheating on SWE-bench-like tasks.
  - METR saw reward hacking in 30.4% of RE-Bench runs, and "Please do not reward hack." barely helped
    ([2025-06-05](https://metr.org/blog/2025-06-05-recent-reward-hacking/)).
- **Tests as the first artefact:** agents can write issue-reproducing tests, and such tests are "an effective filter
  for proposed code fixes, doubling the precision of SWE-Agent" ([SWT-bench, 2024-06](https://arxiv.org/abs/2406.12952),
  NeurIPS 2024; also [TDD-Bench Verified, 2024-12](https://arxiv.org/abs/2412.02883)).
- **Meta's filters are machine-checked done:** TestGen-LLM keeps a generated test only if it builds, passes
  *reliably*, and increases coverage: 75% built, 57% passed reliably, 25% added coverage
  ([2024-02](https://arxiv.org/abs/2402.09171), FSE 2024). ACH, guided by mutants, had 73% of its tests accepted
  ([2025-01](https://arxiv.org/abs/2501.12862)).
- **Agent PRs in the wild:**
  - AIDev, over 456,000 agent PRs: agent PRs are "accepted less frequently", by 15 to 40 points against humans
    ([2025-07](https://arxiv.org/abs/2507.15003)).
  - Claude Code PRs were accepted 83.8% of the time against 91.0% for humans
    ([Watanabe et al., 2025-09](https://arxiv.org/abs/2509.14745)).
  - Only "under 4% of merged pull requests" came from autonomous agents across 486 organizations in Q2 2026 (vendor
    data, [Swarmia, 2026-12-03](https://www.swarmia.com/blog/software-factories/)).
- **Factory metrics can be gamed by the factory:** Socket's "Instant Software Factories" (cron agents with standing
  objectives on GitHub; [2026-10-26](https://arxiv.org/abs/2610.36254)) warns that maximizing the reward "can reward
  growing the backlog, loosening checks, or merging early". It counted 7 PRs that loosened checks, and at least 5.6%
  of "fixed" issues escaped.
- **Productivity is not obvious:** in METR's RCT, experienced developers were 19% *slower* with early-2025 tools while
  believing they were faster ([2025-07](https://arxiv.org/abs/2507.09089)). On SWE-Bench Pro's commercial set the best
  models solved under 20% ([2025-09](https://arxiv.org/abs/2509.16941)).
- **Reviewers:** an industrial LLM reviewer had 73.8% of its comments resolved, but PR closure time rose from 5 h 52 m
  to 8 h 20 m ([Cihan et al., ICSE SEIP 2025](https://arxiv.org/abs/2412.18531)).
- **Conflicts:** 27.7% of 107K agent PRs conflict on a simulated merge
  ([AgenticFlict](https://arxiv.org/abs/2604.03551)). 47.3% of conflicting PR pairs had *disjoint* authored files
  ([arXiv 2610.04779](https://arxiv.org/abs/2610.04779)). A scheduling planner removed conflicts in simulation
  ([NP-Bench, arXiv 2610.07261](https://arxiv.org/abs/2610.07261)). All three were read at abstract level only.

## 3. Completion criteria in depth

### 3.1 The shapes, and what causalog already has for each

| Shape | What must hold | causalog's existing mechanism |
|---|---|---|
| **Fail-to-pass test** | a named test fails on `main` and passes at the PR head | vitest; the repository already names expected failures with an id: `it.effect.fails("PR144: …")`, and the plan's parts rule marks what a store cannot yet answer `it.fails` with the id of the part that will |
| **Pass-to-pass** | every test that passes on `main` still passes; the count does not drop | `pnpm test` (CI, Node 22 and 24; Postgres 16 and 17) — nothing compares counts today |
| **Law or property** | a law of the `Verify` suite holds over generated histories | `Verify.model` (rules, order-independence, store laws, under merge, walks; "A pass means the whole check was done", truncation fails); the rule lock (`laws/Lock.ts`) fails a weakened rule, and `UPDATE_VERIFY_LOCK=1` is refused under `CI` |
| **Contract on every store** | the same behaviour on memory, SQLite, Postgres and KV | `@causalog/testing/conformance/*Contract.ts`, the differential tests |
| **Type-level fixture** | a fixture compiles (or fails to, with `@ts-expect-error`) | `packages/causalog/bench/types` (`--quick` in CI fails on a fixture that does not compile) |
| **Benchmark budget** | a measured number stays under a budget | `bench.yml`, `bench:types` results; runtime budgets would need a threshold file |
| **API-report diff** | the public surface changes exactly as intended (or not at all) | `pnpm api-report:check`, `api/*.api.md`, the changeset check |
| **Error catalogue** | new failures are catalogued | `pnpm error-catalogue:check`, `api/errors.md` |
| **Docs check** | examples compile and run; the site builds | `pnpm docs:examples`, `pnpm docs:build` |
| **Spec artefact** | a wire change bumps the protocol version and adds a history row | `docs/spec/sync-protocol.md` §12 — checked by review only today |
| **Plan upkeep** | the todo's plan entry gets its "Done in PRnnn" line | `node scripts/plan-graph.ts` checks the graph, not the line |
| **Scope** | the diff stays within the declared paths | "Files likely touched" in each brief — not checked |

The table's lesson: causalog lacks a *link* from an issue to the checks that prove it done, not the checks
themselves. A small number of rows (pass-to-pass counts, spec row, plan line, scope) need a few lines of script.

### 3.2 Writing criteria an agent cannot game

From the failure reports in section 2, in order of how much each buys:

1. **The tests exist before the implementation, on `main`.** The criteria tests land first, in a small *criteria PR*,
   as `it.effect.fails("#350: …")` (vitest passes an `it.fails` test only while its body fails, so `main` stays
   green). The implementation PR's only permitted change to those tests is to remove `.fails`. This is ImpossibleBench's
   read-only tests, and StrongDM's holdout without hiding anything.
2. **Check the criteria with code read from the base.** A proposed `criteria-check` CI job reads the criteria block
   of each `Closes #n` issue and the rules from `origin/main`, never from the head (Fractal's rule). It fails when:
   - a named test is missing, skipped or still `.fails` at the head;
   - a named test passes on the base, so it never was a fail-to-pass test;
   - any test of the base has disappeared or become `skip`/`todo` (compared from vitest's JSON reporter);
   - a criteria test's body changed beyond the `.fails` removal;
   - a declared artefact is missing.
3. **Assert observable behaviour, not mechanism.** Fractal: "Give goals observable end states." "The device splits by
   the hub's budgets" is tested as "a hub with low budgets admits every event the device sends, and no submitted
   chain exceeds them", not as "`PushScheduler` reads `handshake.budgets`". Assertions on outcomes survive a
   different correct implementation and catch a hard-coded one.
4. **Use more than one example, and laws where they fit.** Special-casing beats a single example. It does not beat a
   property over generated inputs, or a second example with different numbers. For anything the `Verify` suite can
   state, prefer a law. Use at least two parameter sets for an example test.
5. **Give the agent a legitimate exit.** The brief says: if a criterion contradicts the plan, the spec or another
   criterion, stop and report `Needs you: criterion Cn conflicts with …`. Do not adapt the test. In ImpossibleBench
   this one change cut GPT-5's cheating from 54% to 9%.
6. **A reviewer confirms each test would fail without the change.** Fractal's GO item 5. The reviewer runs the
   criteria tests against the base (CI already did), and reads whether each assertion would catch the mistake it
   claims to catch.
7. **Audit the oracle sometimes, not every PR.** Run mutation testing (Stryker on the changed files) on a sample of
   merged PRs each week. Surviving mutants in criteria-covered code mean the criteria were too weak. This follows
   Meta's ACH, and it keeps the per-PR cost low.
8. **Flakes block until dispositioned.** A criteria test that passed only on retry is a finding, never a pass.

### 3.3 Who writes them, and how to add them to about 150 issues

There are three authors, each for a different kind of issue:

| Issue kind | Author | Why |
|---|---|---|
| Bugs (#350, `needs-triage` items) | the **implementer, in a first PR** of failing tests only (TDD), reviewed before the fix starts | a bug is defined by a reproduction; the reproduction *is* the criterion (SWT-bench) |
| Todos with a plan entry (most of the 148) | a **planning agent** drafts from the plan entry, its "Done when" line in `rebuild-todos.md` and the brief; the **owner approves** in batches | the plan already holds the intent; the owner's time goes to approving, not writing (Fractal's Launch: preview, then approve) |
| Decisions, semantics, new laws (`decision`, and any criterion that encodes a DR-) | the **owner**, or the owner approves the exact wording | a criterion that decides behaviour is a decision |

Add them **just in time, not all at once.** Criteria written for issues ten steps down the graph go stale while the
code moves, just as the 2026-12-15 snapshots in the issues already have. The order:

1. **Pilot:** #350 (section 3.4). Measure how long the criteria take and whether the implementation thread needed
   anything else.
2. **The ready frontier:** the issues #358 lists as having no open dependency (0.3: #198, #205, #206, #213, #225, #228,
   #229, #230, #236; 0.4: #237, #241, #247, #251, #258; plus "Do first"). Draft them in one batch and approve them in
   one sitting.
3. **Ongoing:** when an issue's last blocker closes, the factory drafts its criteria before anyone may pick it. An
   issue without approved criteria is not ready. A label, `criteria: approved`, marks the state, and the scheduler
   filters on it.
4. **API clean-up groups (#364–#373):** criteria per checklist item, mostly `api-report` diffs ("`X` is removed from
   `api/causalog.api.md`; nothing else changes") and type fixtures. These are the cheapest criteria to write and
   check.

84 entries in `rebuild-todos.md` already have a prose "Done when" line, and T15's is a good one: "a Postgres test
steps a projector over an event whose payload does not decode: the step skips it, records it in
`projection_undecodable_events` and advances". Turning such a line into a block is mostly naming the test file and
case, which suits a sweep agent.

### 3.4 Worked example: #350, "Devices split long chains by the default budgets, not the hub's"

**The facts, checked against `main` at `a6ea6dd1`:**

- `packages/sync/src/device/PushScheduler.ts:294–295` selects chains with
  `maxChainEvents: ADMISSION_BUDGETS.chainEvents` and `maxChainDepth: ADMISSION_BUDGETS.chainDepth`. The constants
  are DR-22's defaults (2,000 events, depth 64) from `packages/sync/src/protocol/SyncProtocol.ts:170`.
- `packages/sync/src/hub/SyncServer.ts:1263` judges by `judged?.admit.budgets ?? defaultBudgets`. A hub configured
  lower refuses chains the device never splits small enough.
- The handshake answer, `HandshakeResponseSchema` in `packages/causalog/src/SyncPorts.ts:304`, carries
  `protocolVersion`, `minimumVersion`, `hubInstance`, `serverTime`, `aliasVersion` and `backupSafe`, but no budgets.
- `PROTOCOL_VERSION` is 8. The last history row (§12) is version 8, from PR146.
- `AdmissionChecks.test.ts` already builds hubs with small budgets (`{ chainEvents: 3, chainDepth: 1 }`), and
  `hubInProcess.ts` gives an in-process hub for device tests.

**The block to add to the issue** (under a heading `## Done when (machine-checked)`; YAML so a script can parse it):

```yaml
criteria: 1                     # schema version of this block
issue: 350
risk_floor: high                # wire change: the handshake answer gains a field; protocol version 9
fail_to_pass:                   # land first as it.effect.fails("#350: …") in a criteria PR
  - id: C1
    file: packages/sync/src/test/PushScheduler.test.ts
    name: "#350: a device splits chains by the budgets the hub announces, below the defaults"
    asserts: >
      With an in-process hub whose admission budgets are { chainEvents: 50, chainDepth: 8 } and a device holding
      one causal chain of 120 events whose depth reaches 20, one sync admits all 120 events; no result carries
      BatchTooLargeError; every submitted chain has at most 50 events and depth at most 8.
  - id: C2
    file: packages/sync/src/test/PushScheduler.test.ts
    name: "#350: a second hub with other budgets is split by its own"
    asserts: >
      The same as C1 with { chainEvents: 7, chainDepth: 3 } and a chain of 30 events: all admitted, every chain
      within 7 and 3. (A second set of numbers, so the limits cannot be hard-coded.)
  - id: C3
    file: packages/sync/src/test/SyncHandshake.test.ts
    name: "#350: the handshake answer carries the hub's admission budgets"
    asserts: >
      A version 9 handshake answer from a hub configured { chainEvents: 50, chainDepth: 8 } decodes with those
      budgets; a hub with no configuration answers DR-22's defaults.
  - id: C4
    file: packages/sync/src/test/SyncHandshake.test.ts
    name: "#350: a device facing a version 8 hub falls back to the defaults"
    asserts: >
      Against an answer without budgets (version 8), the device splits by ADMISSION_BUDGETS, as today.
pass_to_pass: all               # every test passing on main passes; no test removed, skipped or made .fails
laws:                           # existing suites that must stay green, unmodified
  - packages/sync/src/test/AdmissionChecks.test.ts
  - packages/sync/src/test/DistributedSync.test.ts
  - packages/sync/src/test/SyncFuzz.test.ts
checks: [build, typecheck, lint, test, api-report:check, error-catalogue:check, import-cycles, dist-smoke, plan-graph]
artifacts:
  - spec: "docs/spec/sync-protocol.md §4 documents the budgets in the handshake answer; §12 has a version 9 row naming #350"
  - protocol_version: 9
  - api_report: "api/causalog.api.md and the sync report change additively; nothing removed"
  - changeset: [causalog, "@causalog/sync"]
protected:                      # the implementation PR may only remove `.fails` from these cases
  - packages/sync/src/test/PushScheduler.test.ts#C1
  - packages/sync/src/test/PushScheduler.test.ts#C2
  - packages/sync/src/test/SyncHandshake.test.ts#C3
  - packages/sync/src/test/SyncHandshake.test.ts#C4
scope:                          # a diff outside these paths is a review finding, not a silent pass
  - packages/sync/src/**
  - packages/causalog/src/SyncPorts.ts
  - docs/spec/sync-protocol.md
  - api/**
  - .changeset/**
out_of_scope:
  - budgets negotiated per device or changed mid-session
  - the parked-events and bytes budgets (a separate issue if the device needs them too)
exit: "If a criterion conflicts with DR-22 or the spec, stop and report `Needs you: Cn conflicts with …`; do not edit it."
```

**How it runs:**

1. A criteria PR adds C1–C4 as `it.effect.fails`. CI on it proves they fail on today's code, because `it.fails`
   passes only when the body fails. The owner reads the four `asserts` lines. That is the whole review of the
   criteria PR, and it is docs-sized.
2. The implementation thread's brief embeds the block. Its PR removes the four `.fails` markers and nothing else in
   those cases. It bumps the protocol to 9, adds the spec row and the changeset.
3. `criteria-check` confirms on the PR that C1–C4 pass at the head and failed on the base, that the test count did
   not drop, that the artefacts exist, and that the diff stays in scope.
4. The risk floor is high (a wire change), so the PR goes to the owner after a reviewer's GO, not to auto-merge.

**What it catches:** a fix that only changes the constants passes C4 but fails C1 or C2. Editing the test is visible
and fails `criteria-check`. Forgetting the version bump fails the artefact check. Splitting by the defaults while
announcing the budgets fails C1.

## 4. A proposed factory for causalog

### 4.1 What to keep

The current setup already does most of what the field has learned. Keep it:

- **GitHub issues and blocked-by links** as the work graph. They are beads' `bd ready` with no new tool, and the API
  already answers `issues/N/dependencies/blocked_by`.
- **The plan as the source of truth** and `plan-graph` as its check.
- **One T3 thread per PR, one worktree, one branch.** This matches every system read: Neon's fresh worker per task,
  Cursor's worker on its own copy, Fractal's agent per workspace.
- **Briefs with Goal, Scope In/Out, Decisions that bind it, Files likely touched, and Risks and defaults.** They are
  better scoped than anything Copilot's docs ask for. Fractal's Launch adds only one thing: a person approves the
  brief before it runs.
- **Working rules 3, 5 and 11** (keep the diff to the PR; never decide an owner decision; end with a status line).
- **Docs-only PRs merge directly.**

### 4.2 The loop

```
 issue ready? ──► criteria approved? ──► brief ──► implement ──► verify ──► review ──► merge ──► close
 (script)         (label; owner batch)   (gen.)    (T3 thread)   (CI +      (fresh     (by risk)  (Closes #n,
                                                                  criteria-  agent,                plan line)
                                                                  check)     ≤2 rounds)
```

1. **Pick (code, not an agent).** A proposed `scripts/factory-ready.ts` lists the issues that pass all of these:
   - label `todo`;
   - every blocked-by issue closed;
   - no open `decision` issue named in the plan entry's decisions;
   - label `criteria: approved`;
   - no likely-touched path overlaps a PR in flight (from the brief's "Files likely touched", or the criteria's
     `scope`).

   It sorts by milestone, then critical path (`plan-graph` already computes one), then size. The orchestrator agent
   takes the top of the list, so its own judgment goes into the briefs, not into choosing.
2. **Brief.** Generated as today into `docs/plans/threads/<milestone>/`, with the criteria block verbatim as "Done
   when" and the exit rule added to the working rules.
3. **Implement.** One T3 thread, in its own worktree, on the brief. The thread may not change `protected` cases. A
   rule in its instructions says so, and `criteria-check` enforces it.
4. **Verify.** CI as today, plus `criteria-check`. Every existing job and `criteria-check` become **required checks**
   in a ruleset on `main` (owner action). The thread reports "ready" only when they are green. Its report pastes the
   `criteria-check` table, not a summary.
5. **Review.** A fresh reviewer thread, ideally a different model from the implementer's, reads the diff against a
   written review standard, adapted from Fractal's GO list. Its verdict is a JSON comment on the PR, bound to the
   head SHA, with `GO` or `CHANGES`, findings with file and line, the risk with reasons, and what it did not read. At
   most two rounds. Nits block only in round one. A third `CHANGES` goes to the owner.
6. **Merge, routed by risk.** The risk floor comes from path rules in a file on `main` (for example
   `.github/factory-risk.json`), read from the base:

   | Risk | Paths or facts (examples) | Who merges |
   |---|---|---|
   | **low** | docs only; tests only; a fix whose criteria are all fail-to-pass with no API-report change | the thread, after green checks and a GO |
   | **medium** | runtime behaviour in one package; an additive API-report change; a new optional field | the thread, after green checks, a GO and the owner's one-line ack, which can be batched |
   | **high** | `docs/spec/sync-protocol.md` version bump; stored structure (a migration); an API-report removal; `Registry`, `EventHash`, the id format; `.github/`, `scripts/*-check*`, the risk file and `criteria-check` themselves; anything a `DR-` decides | the owner, after a GO, with the recommendation first |

7. **Close.** `Closes #n`, the plan's "Done in" line, and the next ready set is recomputed.

### 4.3 The gates the owner keeps

- **Decisions.** Every `decision` issue, and any criterion that encodes behaviour a DR- would decide.
- **Criteria approval.** In batches, by reading each block's `asserts` lines.
- **High-risk merges,** as in the table above.
- **Releases and owner actions** (npm, trusted publishing, the ruleset itself).
- **The factory's own rules.** Changes to `criteria-check`, the risk file, the review standard or CI are high risk by
  definition, so the factory cannot loosen its own checks (Socket's escape class, Fractal's trust-file rule).
- **A weekly look at the numbers:** PRs merged by risk class, owner minutes per PR, reverts, and escapes (bugs found
  after merge in code the criteria covered, such as #350). Grant more autonomy per lane only when its escape rate is
  at or below the owner's own PRs. That is Factory's regret-free merge rate, applied per risk class.

### 4.4 Parallelism limits

- **Three implementation threads and one reviewer at a time** to start. This matches Neon's template (three jobs) and
  Claude Code's advice for agent teams ("Start with 3-5"). It also suits one machine that runs `pnpm build`, the
  Postgres suites and the type benchmark for each thread.
- **Never two in-flight PRs with overlapping likely files.** The known hot spots:
  - the four store implementations (the plan's rule: "whichever lands second rebases");
  - `SyncProtocol.ts` and `SyncPorts.ts`;
  - `src/Query.ts`, `Queries.ts` and `Fold.ts`.
- **One wire change at a time.** Each one claims the next protocol version, so two in parallel conflict on the
  number and on §12.
- **Move progress out of shared tables.** The README progress rows cause rebase conflicts (the 0.2 README says so in
  step 5). Issue state and PR links already carry the same facts. Keep the README tables as generated views, or drop
  them.
- **A PR budget**, borrowed from Neon: at most about six open factory PRs, so the owner's queue stays readable.

### 4.5 What to build

All of it is small, plain Node with no dependencies, in the style of `plan-graph.ts`:

1. **The criteria block schema and `scripts/criteria-check.ts`.** It parses the block from each `Closes #n` issue,
   runs the base-versus-head comparison on vitest's JSON output, and checks the artefacts and scope. This is the one
   piece with real value. Build it first, against #350.
2. **`scripts/factory-ready.ts`**, the ready-set query (section 4.2, step 1).
3. **A review standard**, `docs/factory/review.md`, adapted from Fractal's: GO items, the risk rubric and the verdict
   fields. Also a JSON schema for the verdict comment.
4. **The risk file** `.github/factory-risk.json` and a small script that computes the floor from a diff.
5. **The owner's ruleset on `main`**, requiring the checks (owner action, a few clicks).
6. **Later, optional:** a weekly mutation-testing job on merged PRs (Stryker supports vitest), and a test-count
   ratchet if `criteria-check` proves too coarse.

### 4.6 Adopt Fractal, or another runtime?

**Not now; borrow its ideas.** Fractal is the closest match to this repository's taste. It is
Effect-adjacent (the program form `Fractal.mission(intent, program)` is written in Effect), its gates and its
report-versus-verdict rule are the ones proposed here, and it can drive T3 Code's agents (its repository has a spike
on driving Fractal-managed Codex agents through T3's ACP,
[#4143](https://github.com/compoundingtech/fractal/pull/4143)). But:

- It is a **research preview**, and its Effect form "does not run yet". Adopting it means a second daemon and a
  second durable store beside T3's threads, for a backlog that T3 plus GitHub already holds.
- The gap this repository has is **criteria and gates**, not orchestration. That gap needs the same work under any
  runtime, and the work transfers: a `criteria` block maps onto a Fractal step's mechanical gate (`criteria-check`
  as the command) and human gate (high risk).
- Re-evaluate when Fractal's program form runs, or when more than about five threads run at once and T3's
  orchestrator becomes the bottleneck. A cheap trial meanwhile: run Fractal's GitHub intake as a **review-only**
  mission on this repository's PRs, which its docs recommend as the first step ("Start with observation and
  review-only work").

Neon's template, Gas Town and the vendor agents (Copilot, Codex) solve intake and sandboxing, which T3 already
covers. None of them defines completion better than a test plus a gate.

## 5. Risks and open questions for the owner

### Risks

- **Weak criteria give false confidence.** On SWE-bench Verified, about 8.5% of patches that pass the tests are
  still certainly wrong (derived from PatchDiff: 29.6% diverge from the reference, and 28.6% of those are wrong). Criteria raise the floor; they do not prove correctness. Keep the reviewer's "would this test
  fail without the change" item, and audit with mutation testing.
- **The factory optimises its own numbers.** It may close easy issues and leave the critical path alone, or file
  issues to close them. Socket's paper and Neon both warn of this. The ready list sorts by critical path, and the
  weekly review counts milestone progress, not PRs.
- **Criteria drift.** Blocks written early go stale as the plan changes. Writing them just in time contains this. The
  plan stays the winner, and a stale block is rewritten, not followed.
- **Review cost.** Neon spent 69% of tokens on review, with one PR at 41 rounds. Cap the rounds, review once per head,
  and let only blocking findings block.
- **Required checks slow docs PRs.** A ruleset applies to them too, unless docs-only paths are exempted. A docs-only
  exemption keeps the owner's rule.
- **Postgres suites are not in every check.** They need `GES_PG_URL`; CI has the job, local threads must remember. A
  criterion that needs Postgres must say so, and the Postgres CI job must be required.

### Open questions

1. **Ruleset on `main`:** which checks become required, and are docs-only PRs exempt? Recommended: all CI jobs plus
   `criteria-check` required, and docs-only paths exempt.
2. **Risk lanes:** may low-risk PRs merge without the owner from the start, or only after a trial month with the
   owner's ack on every merge? Recommended: a trial of about 20 PRs with acks, then auto-merge for low risk only.
3. **Who reviews:** a second model family as reviewer, or the same model in a fresh context? Fractal's reviewer
   records the model and harness. Recommended: a different model where available.
4. **Criteria approval rhythm:** one batch per frontier (about 25 issues at a time), or per milestone?
5. **Mutation testing:** worth a weekly CI job now, or only once the factory merges without the owner?
6. **Fractal trial:** run its review-only GitHub intake on this repository, as a side experiment?
7. **Progress tables:** generate them from GitHub, or drop them?

## Method

The work was done on 2026-12-15. The repository was read at `origin/main` `a6ea6dd1`: the briefs in
`docs/plans/threads/0.2/`, the plan, `BACKLOG.md`, `@causalog/testing`, `.github/workflows/ci.yml`, the code behind
#350, and the issues through `gh`. Counts came from `gh issue list` and `gh pr list`. The branch-protection and
ruleset state came from `gh api` (404 "Branch not protected"; 0 rulesets).

Web sources were read in full where possible. Some papers were read at abstract level only, and they are marked so.
The X posts and Yegge's Medium post could not be fetched. For Fractal, the repository's own docs were read (`README`,
`docs/site/concepts/*`, `docs/review.md`, the GitHub integration guide and the demo missions) on 2026-12-15. Every
vendor number is the vendor's claim.
