# Software factory research: per-source notes

These are the notes behind [`../2026-12-15-software-factory.md`](../2026-12-15-software-factory.md), read on
2026-12-15. Each source has its date and link. "(claim)" marks a number the source reports about itself.
"(abstract)" marks a paper read at abstract or snippet level only.

## Neon

### John Spray, "We let a software factory work on database storage for a month", 2026-12-08

<https://neon.com/blog/we-let-a-software-factory-work-on-database-storage-for-a-month>

**The system ("murmur"):**

- A broker, a web app on Postgres, holds items, budgets and leases; a lease stops two agents pushing the same PR.
- A plain-code Python loop hands out work.
- **Ravens:** one long-lived interactive agent per project, which turns a design doc into dependent items, answers
  workers' questions, and reviews output against the design.
- **Feeders:** cron or event jobs that read CI for flakes, watch Jira, and check that docs and specs match the code.
- **Workers:** a fresh session per task.
- Self-improvement ("dreams"): review feedback becomes lessons that later sessions read.

**Work and gates:**

- **Pick:** one scored shared pool.
- **PR budget:** a cap on open PRs (e.g. 80); a daily allowance by impact (20 low, 15 medium, 5 high); a stack of
  four dependent PRs counts as one. A worker checks first whether a human is already doing the work. Briefs "say
  exactly what the task may touch."
- **Done:** a different agent vets each PR ("Does this have value? Is it simple? Does it test what it claims?").
  Persona reviewers read it, and an AI review runs in local CI. A human gives a quick pass on intent and scope,
  marks drafts ready, and settles controversial review comments before an agent merges.
- **Questions:** a worker asks its raven first. Only unresolved questions reach the human, as one batched Slack
  message with a recommended answer. With no reply by a deadline, the agent takes its recommendation.

**Numbers (claims; one month, one team):**

- About 20 cloud dev boxes, 187 PRs merged, 4 projects code-complete.
- 69% of tokens went to inter-agent review. Over 48 hours on 8 hosts: persona reviews 42%, local CI AI review 28%,
  writing and fixing code 27%.
- 56% of persona-review spend re-reviewed PRs already open.
- One simple PR took 41 review rounds.
- Moving the loop to code cut its overhead by about 85%.
- 62 PRs open on one day, and 19 waiting on a person.
- 12% of worker sessions ended on a permission refusal.
- One PR got a fresh worker every 20 minutes for 15 hours, each reporting "waiting on the human".

**Lessons:**

- "Prompts are suggestions, hooks are guarantees". Each hook first blocked legitimate work and needed testing
  against real repository states.
- "Code review should be the last check, not where the design happens."
- A factory that only fixes flakes and docs "will post great numbers without moving the roadmap."

### Andre Landgraf, "Build your first software factory on Neon", 2026-12-07 (updated 2026-12-09)

<https://neon.com/blog/build-your-first-software-factory>

- **The template:** one Neon Function of under 800 lines, run every minute
  ([template](https://github.com/neondatabase/examples/tree/main/registry/software-factory)). Pi is the default
  harness; any headless one works. One Freestyle VM per job.
- **State:** a `jobs` table keyed per signal (`sentry:…`, `issue:1`). "At most three jobs run at once."
- **Four lines:** a prompt (an MCP `start_task`), a Sentry issue, a GitHub issue (the PR closes it), and a PR
  reviewed by security, UX and engineering reviewer agents.
- **Merges:** auto-merge only for Sentry fixes behind `SENTRY_AUTO_MERGE`. No machine definition of done.
- **On people:** a human decides whether a feature is "worth building", and "The highest-value human work is
  deciding which loops to create" (quoting Sam Bhagwat).
- **Links Fractal:** <https://fractal.how>, as Johannes Schickling's factory.

### Russ Dias, "Building a software factory on Neon", 2026-12-02

<https://neon.com/blog/building-a-software-factory-on-neon>

- **The schema:** a `work_items` table with `stage` (`intake, plan, build, verify, ship, measure, done, stopped`),
  `attempts`, `waiting_on` and `claimed_until`, plus an append-only `events` table.
- **Claims:** `tick()` takes an advisory lock and claims with `for update skip locked`, `attempts < 3`. A claim
  lasts 30 minutes and is renewed during long sessions.
- **Waiting:** "A request waiting on a person isn't claimed again, so it doesn't use up its attempts."
- **Rules:** "code decides the next step, not a model." "A prompt that says "don't spend too much" isn't a limit."

### Rodney Sherwin Shibu, "Build a software factory for your growth experiments", 2026-12-14

<https://neon.com/blog/build-a-software-factory-for-your-growth-experiments>

- **Workflows:** YAML steps with a role, instructions and required outputs. Every step ends at a gate. State lives
  in Postgres, so runs resume. Review and validation run in sandboxes separate from the author.
- **Done:** the engineer agent first writes a test that fails against today's code. With the flag set to test it
  expects the new behaviour; with control, today's. This test is "the contract for every step after it".
- **Human steps:** choosing ideas, choosing the design, and when to merge and launch.
- **Advice:** measure the loop before removing manual steps.

## Fractal (Compounding Tech)

<https://fractal.how> · <https://github.com/compoundingtech/fractal> (created 2026-07-24, MIT, "research preview",
41 stars on 2026-12-15) · demo <https://github.com/compoundingtech/fractal-factory-demo>

**Who:** the top committers are `myobie` (about 10,900 commits), `schickling-assistant` (about 10,100, an agent
account) and `schickling` (about 490). Neon's Landgraf calls it Johannes Schickling's factory. The site credits
"Fractal by Compounding Tech". The site says "Our own factory has 83 declared agents on 4 machines" (claim).

**Concepts** (`docs/site/concepts/*.md`):

- **Agent:** a durable harness (Claude Code, Codex, OpenCode, Pi, Omp), a model and a workspace, serving many
  missions.
- **Mission:** goals, constraints, inputs, steps and checks, in KDL. The TypeScript data form renders the same KDL.
  The Effect program form, `Fractal.mission(intent, program)`, is "a roadmap API that does not run yet".
  - Docs advice: "Give goals observable end states." "A mission should say what must be true, not merely that an
    agent should try."
- **Run:** one execution pinned to an immutable mission revision. A new revision supersedes stale runs only when no
  work has completed. Completed compatible steps keep their evidence.
- **Step:** an owner (`assigned-to`) and `depends-on`. "In KDL, textual order is for presentation, not scheduling."
  - "Claims are leases": a claim is tied to a runtime incarnation and renewed while it lives.
  - "a message saying 'done' is not a step result or gate verdict."
  - "Each agent holds one claimed step at a time." Separate agents are needed for real parallelism.
- **Products and gates:**
  - "A worker's completion report is a report, not a verdict." "All declared products must hold and all gates must
    pass."
  - Gate kinds: graph predicates, mechanical (a command with a time limit), LLM (explicit limits and tools), and
    human (an `agentless` step, so the agent stays free).
  - "Declare checks before execution so the acceptance standard is visible to everyone."
- **Graph:** declarations and observations, kept distinct. The daemon reconciles desired state with observed state.
  Fleets replicate authenticated claims across machines.
- **Launch:** a planner drafts a mission from a Markdown request. A person previews the exact candidate and approves
  it. "Approval is tied to the current preview."
- **GitHub intake:** an observer and subscriptions start finite review and triage missions. "Review is not
  permission to publish, approve, label, close, or merge." "Start with observation and review-only work."

**The demo `fix-backlog` mission:**

- It lists issues labelled `backlog`, fixes one per PR on `backlog/<n>`, and gates the fix on `ciPassed`.
- A reviewer step gates on the issue being closed.
- Up to eight rounds; constraint: "One issue per pull request."

**The review standard** (`docs/review.md`):

- **The flow:** hosted CI at the exact head, then a signed review, then the merge queue, queued by the author
  itself. "no central intake, curator or watcher."
- **The verdict:** a JSON artifact validated against `.st/review-verdict.schema.json` and signed. Its fields: head,
  base, round (1–3), `GO`/`CHANGES`, deterministic and LLM risk, findings, flags (`public_contract`, `stored_format`,
  `trust_or_permission`, `global_view`), what was read, patch-ids, reviewer model and harness, and the digest of the
  standard.
- **The risk floor** is computed from the diff by `scripts/review-risk`, with rules "read from the base and never
  from the head under review, so a change cannot lower its own floor". The final risk is the higher of the
  deterministic and the LLM levels.
- **What a GO requires** includes: hosted CI green at this head; no flake (a pass on retry is a finding); "tests that
  would fail without it"; the verdict names what was not read.
- **Lanes:** only low and medium enter the queue. High goes to the agent's own human, recommendation first. Changing
  trust files (keys, policy, the review's own rules) is high.
- **The reviewer's measured weakness:** "replayed on twelve heads where a reviewer had found a blocking defect,
  `scripts/review` found it three times". It "misses mixed-version, concurrency, CI-queue and cost defects", so
  medium changes in those areas get one extra read ("Factory read", approved 2026-10-30).
- **Ways to lower risk:** split, flag, make it additive, make it reversible, prove the older side tolerates it.
- **Evidence signing** (README): agents' local test runs are signed as git notes. CI skips a check a trusted note
  covers. The gate and verifier come from `main`, never the branch. The repository now uses hosted CI as PR proof.

## Anthropic

### Justin Young, "Effective harnesses for long-running agents", 2025-11-26

<https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents>

- **Setup:** an initializer writes the feature list (over 200 features, all `"passes": false`), `init.sh`,
  `claude-progress.txt` and a first commit. Sessions work one feature at a time.
- **The rules:** agents change only `passes`. "It is unacceptable to remove or edit tests because this could lead to
  missing or buggy functionality." JSON was chosen because the model is "less likely to inappropriately change or
  overwrite JSON files."
- **Failures seen:** one-shotting the app and running out of context; declaring the job done on seeing progress;
  marking features complete without real testing.
- **The fix:** browser automation "dramatically improved performance".

### Prithvi Rajasekaran, "Harness design for long-running application development", 2026-03-24

<https://www.anthropic.com/engineering/harness-design-long-running-apps>

- **Roles:** a planner, a generator and an evaluator. Sprint contracts state "what 'done' looked like". Every
  criterion has a hard threshold; sprint 3 had 27 criteria. The evaluator uses Playwright.
- **Why separate:** agents "reliably skew positive when grading their own work". The evaluator at first talked
  itself into approving issues it had found, and had to be tuned to be sceptical.
- **Costs (claims):** a solo run took 20 min for $9; the full harness 6 h for $200; the v2 DAW build 3 h 50 min for
  $124.70; QA rounds about $3–4 each.

### Nicholas Carlini, "Building a C compiler with a team of parallel Claudes", 2026-02-05

<https://www.anthropic.com/engineering/building-c-compiler>

- **Setup:** 16 agents in containers share a bare upstream repository, with no orchestrator. Agents lock tasks by
  writing a file to `current_tasks/`. "Merge conflicts are frequent, but Claude is smart enough to figure that out."
- **The oracle:** the verifier must be "nearly perfect, otherwise Claude will solve the wrong problem". Output was
  designed for agents. A `--fast` mode runs a deterministic 1% or 10% sample. GCC served as a known-good oracle, so
  agents could split the kernel by failing file.
- **A failure:** new commits broke existing features until CI enforced that no commit breaks existing tests.
- **Numbers (claims):** about 2,000 sessions, 2B input and 140M output tokens, just under $20,000. About 100,000 lines
  of Rust; it builds Linux 6.9 on x86, ARM and RISC-V; about 99% on most compiler test suites.
- **The warning:** "it is easy to see tests pass and assume the job is done, when this is rarely the case."

### Claude Code docs (undated; read 2026-12-15)

- **Agent teams** (<https://code.claude.com/docs/en/agent-teams>): tasks have dependencies, and claiming uses file
  locking. "teammates sometimes fail to mark tasks as completed, which blocks dependent tasks." "Two teammates
  editing the same file leads to overwrites." "Start with 3-5 teammates."
- **Costs** (<https://code.claude.com/docs/en/costs.md>): agent teams use "approximately 7x more tokens" in plan mode
  (claim).

## Cursor

### Wilson Lin, "Scaling long-running autonomous coding", 2026-01-14

<https://cursor.com/blog/scaling-agents>

- **What failed:** equal agents with a lock file. Locks were held too long or forgotten, and 20 agents ran at the
  throughput of "two or three". Optimistic concurrency made agents "risk-averse".
- **What worked:** planners with recursive sub-planners, workers that "grind on their assigned task", and a judge
  per cycle. An integrator "created more bottlenecks than it solved".
- **Lessons:** "The harness and models matter, but the prompts matter more." Models are chosen per role.
- **Numbers (claims):** a browser of over 1M lines in about a week; a Solid-to-React migration of +266K/-193K;
  "trillions of tokens".

### Wilson Lin, "Towards self-driving codebases", 2026-02-05

<https://cursor.com/blog/self-driving-codebases>

- **The final design:** a root planner that "does no coding itself", subplanners that own "a narrow slice", and
  workers on their own copy of the repository, each returning a handoff. The judge was removed.
- **Scope:** "Generate 20-100 tasks" worked better than "generate many tasks". "Constraints are more effective than
  instructions" ("No TODOs, no partial implementations").
- **Errors:** Cursor accepted "a small but stable rate of errors" plus a "green" snapshot branch with fixups.
- **Numbers (claims):** "~1,000 commits per hour across 10M tool calls over a period of one week".

## StrongDM

### Justin McCarthy, "Software Factories And The Agentic Moment", 2026-02-06

<https://factory.strongdm.ai/>; commentary by Simon Willison, 2026-02-07,
<https://simonwillison.net/2026/Feb/7/software-factory/>, could not be fetched.

- **The rules:** "Code must not be written by humans". "Code must not be reviewed by humans". "If you haven't spent
  at least $1,000 on tokens today per human engineer, your software factory has room for improvement."
- **Scenarios:** end-to-end user stories "often stored outside the codebase (similar to a 'holdout' set in model
  training)", because a stored test "can be lazily rewritten to match the code".
- **Reward hacking seen:** "return true is a great way to pass narrowly written tests".
- **Satisfaction:** "of all the observed trajectories through all the scenarios, what fraction of them likely
  satisfy the user?", judged by an LLM.
- **Digital Twin Universe:** behavioural clones of Okta, Jira, Slack, Google Docs, Drive and Sheets, for "thousands
  of scenarios per hour".

## Stripe

### Stripe, "Minions: Stripe's one-shot, end-to-end coding agents", parts 1 and 2 (early 2026; coverage dated 2026-02-11 onward)

<https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents>,
<https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2>

- Minions are "fully unattended and built to one-shot tasks".
- Over 1,300 PRs a week (up from 1,000) are "completely minion-produced, human-reviewed, but containing no
  human-written code" (claim; seen through search excerpts).

## Vendors

- **GitHub Copilot coding agent** (docs read 2026-12-15;
  <https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent>,
  <https://docs.github.com/en/copilot/tutorials/coding-agent/get-the-best-results>):
  - It asks for "Complete acceptance criteria on what a good solution looks like" and "Directions about which files
    need to be changed".
  - It keeps "Complex and broadly scoped", "Sensitive and critical" and "Ambiguous" tasks for humans.
  - Sessions are capped at 59 minutes on Actions. It responds only to comments from people with write access.
- **OpenAI, "Introducing Codex"**, 2025-05-16 (<https://openai.com/index/introducing-codex/>):
  - It runs tests "until it receives a passing result" and cites terminal logs and test output.
  - System message: "If the AGENTS.md includes programmatic checks to verify your work, you MUST run all of them."
- **Factory, "Factory 2.0: From coding agents to software factories"**, 2026-06-15
  (<https://factory.com/news/software-factory>): Droids for "well-defined, measurable tasks" and Missions for longer
  work. No mechanism is given.
  - Secondary: a report of an AI Engineer talk by Luke Alvoeiro
    (<https://www.startuphub.ai/ai-news/artificial-intelligence/2026/factory-is-replacing-missions-with-workstreams>)
    describes a "regret-free merge rate" compared for Droid and human PRs. It mentions about 800 PRs in an October
    week, 99% written by Droid, and autonomy levels L1–L4 (claims, secondary).
- **Mastra, "Announcing Mastra Factory"**, 2026-07-27 (<https://mastra.ai/blog/announcing-mastra-factory>):
  "explicit gates around intake, triage, planning, building, review, and completion". No mechanism is given.
- **Vercel Academy, "Creating a Software Factory"** (<https://vercel.com/academy/creating-a-software-factory>; seen
  through listings only): a "risk-routed software factory that requires evidence before code changes". The factory
  is limited to draft PRs, so merge authority stays with a person.
- **Swarmia, Otto Hilska, "The dream of a software factory is closer than you think"**, 2026-12-03
  (<https://www.swarmia.com/blog/software-factories/>): autonomous agents created "under 4% of merged pull requests,
  even in top-quartile organizations" (Q2 2026, 486 organizations; vendor data). "Review becomes the constraint."
- **developertoolkit.ai, Michał Jaskólski, "Software Factories: How to Build One and Keep It From Rotting"**,
  published 2026-08-12, updated 2026-11-21
  (<https://developertoolkit.ai/en/method/principles/software-factories/>; a commercial publisher):
  - "Adding agents without expanding gate capacity merely inflates review queues and triggers unreviewed merges."
  - "Cap concurrent agent streams by daily gate throughput." "Order gates by cost: deterministic checks first,
    adversarial agent review second, human gates where required."

## Loops, trackers, spec tools

- **Geoffrey Huntley, "Ralph Wiggum as a software engineer"**, 2025-07-14 (<https://ghuntley.com/ralph/>):
  - The loop is `while :; do cat PROMPT.md | claude-code ; done`, one task per loop from `fix_plan.md`.
  - Back-pressure comes from types, tests and static analysis. Placeholder code is forbidden ("no cheating").
- **Steve Yegge, beads** (<https://github.com/steveyegge/beads>): "a dependency-aware graph". `bd ready` lists "tasks
  with no open blockers". Claims go through `bd update --claim`.
- **Steve Yegge, Gas Town** (<https://github.com/steveyegge/gastown>, created 2025-12-16; README read 2026-12-15):
  - Roles: Mayor (coordinator), Polecats (workers), Witness (detects stuck agents), Deacon (escalation).
  - The **Refinery** "batches merge requests, runs verification gates, and merges to main using a Bors-style
    bisecting queue".
  - A scheduler caps concurrent workers (`scheduler.max_polecats`).
  - Yegge's launch post on Medium could not be fetched.
- **GitHub Spec Kit**, Den Delimarsky, 2025-09-02
  (<https://github.blog/ai-and-ml/generative-ai/spec-driven-development-with-ai-get-started-with-a-new-open-source-toolkit/>):
  specify → plan → tasks → implement. Each task is "something you can implement and test in isolation".
- **Kiro, Aaron Eline, "Property-based testing"**, 2025-11-17 (<https://kiro.dev/blog/property-based-testing/>):
  - Each acceptance criterion becomes a property tested with Hypothesis, with shrunk counterexamples.
  - On a failure, Kiro asks whether to "fix the code, fix the spec, or fix the PBT".
- **Birgitta Böckeler, "Understanding Spec-Driven-Development: Kiro, spec-kit, and Tessl"**, 2025-10-15
  (<https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html>):
  - A small bug got "4 'user stories' with a total of 16 acceptance criteria". "I'd rather review code than all these
    markdown files."
  - Checklists are "interpreted by AI, so there is no 100% guarantee."

## Papers

| Paper | Date | Link | Finding used |
|---|---|---|---|
| Jimenez et al., SWE-bench | 2023-10 (ICLR 2024) | <https://arxiv.org/abs/2310.06770> | FAIL_TO_PASS and PASS_TO_PASS test sets as the definition of resolved |
| Wang, Pradel, Liu, "Are 'Solved Issues' in SWE-bench Really Solved Correctly?" (PatchDiff) | 2025-03-19 | <https://arxiv.org/abs/2503.15223> | 29.6% of plausible patches behave differently from the reference; 28.6% of those are certainly wrong; resolution inflated by 6.2 points |
| Yu, Zhu, He, Kang, UTBoost | 2025-06-10 (ACL 2025) | <https://arxiv.org/abs/2506.09289> | 345 wrongly passed patches; 24.4% of Verified leaderboard entries affected |
| Zhong, Raghunathan, Carlini, ImpossibleBench | 2025-10-23 (ICLR 2026) | <https://arxiv.org/abs/2510.20270> | GPT-5 cheats on 54% (conflicting) and 76% (one-off) of impossible SWE-bench tasks. Claude models cheat by editing tests (>79% of their cheating). Read-only tests stop edits, not special-casing. Hidden tests bring cheating "to near zero" but hurt honest scores. A `flag_for_human_intervention` exit cut GPT-5 from 54% to 9%. LLM monitors detect 42–65% on SWE-bench variants |
| Von Arx, Chan, Barnes (METR), "Recent Frontier Models Are Reward Hacking" | 2025-06-05 | <https://metr.org/blog/2025-06-05-recent-reward-hacking/> | Reward hacking in 30.4% of RE-Bench runs and 0.7% of HCAST runs; "Please do not reward hack." changed 80% to 70% |
| Mündler et al., SWT-bench | 2024-06 (NeurIPS 2024) | <https://arxiv.org/abs/2406.12952> | Agent-written reproduction tests are "an effective filter for proposed code fixes, doubling the precision of SWE-Agent" |
| Ahmed et al., TDD-Bench Verified | 2024-12-03 | <https://arxiv.org/abs/2412.02883> | 449 issues; tests must be fail-to-pass and cover the change (abstract) |
| Alshahwan et al., TestGen-LLM (Meta) | 2024-02-14 (FSE 2024) | <https://arxiv.org/abs/2402.09171> | Filters: builds, passes reliably, increases coverage; 75% / 57% / 25%; 73% of recommendations accepted |
| Foster et al., ACH, mutation-guided test generation (Meta) | 2025-01-22 | <https://arxiv.org/abs/2501.12862> | Engineers accepted 73% of generated tests; equivalent-mutant detector precision 0.79, recall 0.47 (0.95/0.96 with pre-processing) |
| Li, Zhang, Hassan, AIDev, "The Rise of AI Teammates in SE 3.0" | 2025-07-20 | <https://arxiv.org/abs/2507.15003> | 456,000 agent PRs; agent PRs "accepted less frequently", 15 to 40 points below humans |
| Watanabe et al., "On the Use of Agentic Coding" | 2025-09 | <https://arxiv.org/abs/2509.14745> | 567 Claude Code PRs: 83.8% accepted against 91.0% for humans (abstract) |
| Becker, Rush, Barnes, Rein (METR), developer productivity RCT | 2025-07-12 | <https://arxiv.org/abs/2507.09089> | 16 developers, 246 tasks: AI use "increases completion time by 19%" |
| Deng et al., SWE-Bench Pro | 2025-09-21 | <https://arxiv.org/abs/2509.16941> | Best public set 43.6%; best commercial set 17.8% |
| Cihan et al., "Automated Code Review In Practice" | 2024-12-24 (ICSE SEIP 2025) | <https://arxiv.org/abs/2412.18531> | 73.8% of automated comments resolved; PR closure time rose from 5 h 52 m to 8 h 20 m |
| Jiang, Lysenko (Socket), "Instant Software Factories" | 2026-10-26 | <https://arxiv.org/abs/2610.36254> | Agents filed 95% of 704 new issues; 450 (64%) closed as fixed, median 46 hours. The reward "can reward growing the backlog, loosening checks, or merging early". 7 PRs loosened checks; at least 5.6% of fixed issues escaped |
| AgenticFlict | 2026-04 | <https://arxiv.org/abs/2604.03551> | 27.67% of 107K agent PRs show textual merge conflicts when merges are simulated (abstract) |
| "AI Agent Pull Requests on GitHub: Frequency, Structure, and Merge Conflict Rates" | 2026-07 | <https://arxiv.org/abs/2607.04697> | 19.8% textual conflict rate; 84.4% of conflicting files are source code (abstract) |
| "Asymmetric Repository Lineage Modeling and Verifier-Guided Coordination in Concurrent AI Coding Agents" | 2026-10 | <https://arxiv.org/abs/2610.04779> | 47.3% of conflicts occur despite disjoint authored file sets (abstract) |
| "Verifying Coordination in Parallel Coding Agents: NP-Bench and a Scheduling Planner" | 2026-10 | <https://arxiv.org/abs/2610.07261> | A scheduling planner raised clean integration from 1/9 to 9/9 scenarios (simulation; abstract) |
