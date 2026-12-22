# The implementation loop

**Status:** version 1, 2026-12-22 · **Used by:** every factory thread that writes or fixes code: the
implementation, a criteria PR, a review round's fixes · **Why:** agents here lost the most time of any repository to
two waits: the whole Postgres suite re-run after a one-line fix (a median of 181 s alone, 524–580 s beside other
work), and `pnpm build` before each test run (1,733 builds in 21 days).

An orchestrator's brief for a thread that changes code links this file. A brief's own "Commands" list still says
what must be green at the end. This file says how to get there without waiting.

## While fixing

1. **No build to test.** The tests and examples read every workspace package from its source, through the
   `@causalog/source` export condition (`vitest.shared.ts`). A test run needs no `pnpm build` before it, and no
   rebuild after an edit, in any package.
2. **Run what the change touches, not the suite.** In the package's directory:
   `pnpm exec vitest run src/test/Foo.test.ts -t "<test name>"`. Name the criteria tests by their titles. A Postgres
   file takes a few seconds on the local server (`GES_PG_URL`, README.md "Running the Postgres suite").
3. **The fast profile for a wider pass.** `CAUSALOG_TEST_BUDGET=fast` cuts each property test's runs to a tenth;
   `pnpm test:fast` runs every package so. The Postgres suite takes about a minute in it. It is for iterating: a pass
   in the fast profile is not the evidence a report pastes.
4. **Build only for what reads `dist/`.** `pnpm typecheck` reads other packages' types from their built `.d.ts`, so
   rebuild before it when an edit changes another package's exports. The docs examples, `api-report` and the dist
   checks read `dist/` too.

## Once, before pushing

5. **The full suite, once.** Run `pnpm test`, with `GES_PG_URL` set for a change to a store, SQL or the projector,
   at the full budgets. Start it in the background, with a timeout sized to the suite (the Postgres suite takes
   about 3 minutes on the local server), and end the turn. Its exit wakes the thread. Do not poll it, sleep, or watch
   CI. Run it again only when code changed since; never re-run an unchanged suite to see whether a failure repeats.
   A failure that passes on a second run is a flaky test to report, not a pass.
6. **The dist checks, once, at the end:** `pnpm build`, then `pnpm dist-smoke` (it runs `workers-check`) and,
   when the template or a guide example changed, `pnpm create-smoke`.
7. **Then the brief's "Commands"**, each once, and push. The report pastes the full run's summary lines, not the
   fast profile's.

## Before the first edit

8. **Compare the change with `scope`.** List the files the change will touch: the code, its tests, snapshots, api
   reports, READMEs and guides, tsconfigs. If any is outside the block's `scope`, stop now with
   `Needs you: scope lacks …`, naming every missing path at once. Do not stop halfway through the work, and do not
   stop once per path.
9. **Postgres from the compose file.** `docker compose up -d --wait` at the root starts Postgres 16 and 17 with
   PostGIS (README.md, "Running the Postgres suite"). Never `docker run` a Postgres of your own: the alpine images
   lack PostGIS, so eight tests fail for no reason, and the containers outlive the thread.

## After pushing

10. **Do not wait for CI.** Once the local checks pass, push, open or update the pull request, and end with
    `Done.` and its link. Do not poll `gh pr checks` or watch a run. CI's result is the orchestrator's: it pastes the
    `criteria-check` table into the PR and resumes the thread only when a check goes red. In the first batches,
    eight resumes existed only to wait for CI.
