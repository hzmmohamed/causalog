# The Q&A archive, stage 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `examples/qa-archive` at stage 1, working from start to finish. It reads a site's dump and replays its
users, questions and answers as events up to a cutoff. It benchmarks four queries on memory, SQLite and Postgres,
serves the read-only site with its cost chips and stage badge, and deploys to Cloudflare over Neon with a README.

**Architecture:** one package in `examples/`. `src/stages/1-qa/` holds stage 1's registry fragment, commands,
queries and pages. `src/model.ts` composes the stages up to `STAGE` into one registry and model. The importer
(`src/import/`) streams the dump's XML, sorts rows by date, and runs the stage's import commands. Each command takes
the row's date as input and passes it to `chain.add`'s `occurredAt`. The Worker (`src/worker/`) serves a
queries-only `Api` and the HTML pages on one `fetch`. A local runner (`scripts/stage.ts`) does what a deploy does:
the gate, the schema, the import, the benchmarks.

**Tech stack:**
- causalog (workspace), `@causalog/{api,postgres,sqlite,alchemy}`
- `effect` and `@effect/sql-pg` at 4.2.1, `@effect/sql-sqlite-node`
- `alchemy` and `@alchemy.run/cloudflare` at 2.0.0-beta.88
- vitest, `tsgo`, oxlint

**Spec:** `docs/superpowers/specs/2026-12-27-qa-archive-design.md`. Screens:
`design/qa-archive/qa-archive.html`, decided in `design/qa-archive/decision.md` (1A, 2B, 3A).

Later stages (2–6) each get their own short plan after this one merges, because their shapes depend on what
stage 1 teaches.

## Global constraints

- The repository's rules (`AGENTS.md`):
  - definitions come from the kit (`Model.kit`), and ids are named through it (`Id("Tag")`);
  - docs code is checked;
  - no RouteLab domain;
  - no old project name.
- Versions as in `examples/company/package.json`: `effect` 4.2.1, `@effect/sql-pg` 4.2.1, `pg ^8.16.3`, `alchemy`
  and `@alchemy.run/cloudflare` 2.0.0-beta.88. The package is private, so it needs no changeset.
- No Stack Exchange name, logo or styles on the site. Every page carries the credit line: "From the <site> site of
  the Stack Exchange network, under CC BY-SA 4.0. Each post links its original and its author."
- Dump data is never committed. `data/` is git-ignored; only scripts, invented fixtures and `results/` go in.
- Local Postgres comes from `compose.yaml`: `postgres://postgres:password@localhost:5416/ges` (PG16).
- The Worker exposes queries only: `Api.make(model, { expose: { queries } })`, with no commands.
- The site's markup follows `design/qa-archive/qa-archive.html`:
  - one column (1A);
  - a cost chip at each section's heading: kind, time and fold-cache outcome (2B);
  - a one-line total at the foot;
  - the stage badge in the bar, a stage note on the home page, and "new in stage N" on the newest stage's parts
    only (3A).
- Comments are stage 3, so stage 1 shows none. The home page lists 30 questions.
- Refusals and conflicts use the names on `main` when this plan runs: G3d (#496) renames them. Check
  `packages/causalog/AGENTS.md` rule 7 first.
- The importer stamps each event at its row's `CreationDate` through `chain.add(…, { occurredAt })` in a
  `Command.make`. It doesn't use `Command.record`, which can't take a date (#551).

## Review Focus

1. **Posts whose owner is missing.** `OwnerUserId` can be absent (a deleted user) or `-1` (the site's Community
   user). The import keeps the post, with no owner backlink, and its page shows "a deleted user". Task 3 owns the
   test.
2. **Answers whose question is missing.** An answer's `ParentId` can point at a deleted question that isn't in the
   dump. The import skips the answer, counts it in the report's "skipped" line, and never fails. Task 3.
3. **XML text as the dump writes it.** Entities (`&amp;`, `&lt;`, `&#xA;` for newlines), non-Latin text and
   right-to-left text in bodies have to round-trip exactly. A body containing `"/>` mustn't end the row early.
   Task 1.
4. **An interrupted import.** It is killed halfway, run again, and the store ends identical to one uninterrupted
   run. No event is appended twice, and none is lost. Task 4.
5. **A query past its bound on a big site.** A hot tag's feed can exceed `bound.events`. The page shows the first
   page of the feed and a "showing the newest N" note, never a 500. Task 6.

---

### Task 1: The package and the dump reader

**Files:**
- Create: `examples/qa-archive/{package.json,tsconfig.json,vitest.config.ts,.gitignore}`
- Create: `examples/qa-archive/src/import/Rows.ts`
- Create: `examples/qa-archive/test/fixtures/site/{Users,Posts,PostHistory}.xml`
- Test: `examples/qa-archive/test/rows.test.ts`

**Interfaces:**
- Produces: `readRows(file: string): Stream.Stream<Row, RowsUnreadable>`, where `type Row = Readonly<Record<string, string>>`
  holds the attributes of one `<row …/>`, entities decoded. `class RowsUnreadable extends Schema.TaggedError` with
  `{ file: string; line: number; reason: string }`.
- Produces: `dumpDate(value: string): DateTime.Utc`, which reads the dump's `2019-03-14T09:21:07.123` as UTC.

- [ ] **Step 1: Scaffold the package.** Copy `examples/company`'s `package.json`, `tsconfig.json` and
  `vitest.config.ts`. Name the package `causalog-example-qa-archive`. Keep the dependencies this plan uses:
  `causalog`, `@causalog/{api,postgres,sqlite,alchemy}`, `effect`, `@effect/sql-pg`, `@effect/sql-sqlite-node`,
  `pg`, and the Cloudflare and Alchemy dev dependencies. Add `.gitignore` with `data/` and `.alchemy/`.
- [ ] **Step 2: Write the fixtures.** Hand-write the three XML files in the dump's format: one `<row …/>` per
  line inside `<users>`, `<posts>` and `<posthistory>`.
  - 4 users, one of them with `Id="-1"`.
  - 3 questions and 4 answers. One answer's `ParentId` names no question, and one question has no `OwnerUserId`.
  - Initial revisions with `PostHistoryTypeId` 1, 2 and 3 (title, body, tags) for each post.
  - One body with `&#xA;`, `&amp;`, `&lt;code&gt;` and the Arabic `مرحبا`.
  - All the content is invented.
- [ ] **Step 3: Write the failing tests** in `test/rows.test.ts`:
  - `"reads every row of a file, attributes decoded"`: `Posts.xml` gives 7 rows. The body row's `Body` equals the
    exact decoded string, with `\n`, `&`, `<code>` and `مرحبا`.
  - `"a row's text may hold /> and quotes"`: a fixture row whose decoded body contains `"/>` reads in full.
  - `"a malformed line fails with RowsUnreadable naming the line"`: a temp file with `<row Id="1" Body="x` fails,
    with `line` equal to 2.
  - `"dates are UTC"`: `dumpDate("2019-03-14T09:21:07.123")` is `2019-03-14T09:21:07.123Z`.
- [ ] **Step 4: Run** `pnpm --filter causalog-example-qa-archive test -- rows`. Expected: FAIL, because `Rows.ts` is
  missing.
- [ ] **Step 5: Implement `readRows` and `dumpDate`.**
  - Read line by line (Node `readline` over a file stream, wrapped as a `Stream`), and parse the attributes of each
    `<row` line with one attribute regex.
  - Decode the five named entities plus `&#x…;` and `&#…;`.
  - Never load a whole file into memory.
- [ ] **Step 6: Run the tests.** Expected: PASS. Also run `pnpm --filter causalog-example-qa-archive typecheck`
  and `pnpm lint`.
- [ ] **Step 7: Commit:** `feat(qa-archive): the package and the dump's row reader`.

### Task 2: Stage 1's model and the composition

**Files:**
- Create: `examples/qa-archive/src/stages/1-qa/{events.ts,commands.ts,queries.ts,index.ts}`
- Create: `examples/qa-archive/src/model.ts`
- Test: `examples/qa-archive/test/model.test.ts`

**Interfaces:**
- Produces, from `stages/1-qa/events.ts`, a registry fragment of plain objects, spread into `Registry.define`:
  ```ts
  export const domains = {
    Community: { UserRegistered: { payload: { seId: S.Int, displayName: S.String }, oneFactPer: ["seId"] } },
    Asking: {
      QuestionAsked: { payload: { seId: S.Int, title: S.String, body: S.String, tagsRaw: S.String },
                       backlinks: { owner: "UserRegistered" }, oneFactPer: ["seId"] },   // owner optional (Review Focus 1)
      AnswerPosted:  { payload: { seId: S.Int, body: S.String },
                       backlinks: { question: "QuestionAsked", owner: "UserRegistered" }, oneFactPer: ["seId"] },
    },
  } as const
  ```
  The builder checks how an optional backlink is declared on this base, and follows the registry's own syntax if
  it differs.
- Produces, from `stages/1-qa/commands.ts`: `ImportUser`, `ImportQuestion` and `ImportAnswer`, each a
  `Command.make` with `offline: true`.
  - Input: the payload fields, the backlinks as `Id.existing(...)` (optional for `owner`), and `at: S.DateTimeUtc`.
  - The handler calls `chain.add(name, { tag, payload, backlinks, occurredAt: input.at })`.
- Produces, from `stages/1-qa/queries.ts`:
  - `QuestionThread({ question })`, **lineage**: `Filter.tag("QuestionAsked", "AnswerPosted")` tracing to the
    question. The fold is a list of posts in order.
  - `TagFeed({ tag, limit })`, **tag + payload**: `QuestionAsked` whose `tagsRaw` contains `<${tag}>` (a JSON
    Logic `in` predicate). The fold is the newest `limit`, with `bound: { events: 50_000 }`.
  - `NewestQuestions({ limit })`, **tag**.
  - `UserActivity({ user })`, **fold**: the user's questions and answers counted, through `tracesTo(user, { via: "owner" })`.
- Produces, from `model.ts`:
  - `STAGES` (a list of stage modules, each `{ n, name, domains, evolve?, commands, queries }`);
  - `registryAt(n)`: `Registry.define` of the domains of stages 1..n spread together, then each stage's `evolve`
    applied in order;
  - `modelAt(n)`: `Model.make("QaArchive", …)`;
  - `apiAt(n)`: `Api.make(modelAt(n), { expose: { queries } })`.

- [ ] **Step 1: Write the failing tests** in `test/model.test.ts`, on `Memory.layer(registryAt(1))`:
  - `"stage 1 imports a question and its answers, dated by the dump"`: `ImportUser`, then `ImportQuestion`, then
    two `ImportAnswer` runs, each with an `at`. `QuestionThread` returns 3 posts in `at` order, and each event's
    `occurredAt` equals its `at`.
  - `"an import run twice appends once"`: running `ImportQuestion` again with the same `seId` and `at` leaves
    `store.count("QuestionAsked")` at 1.
  - `"a question without an owner imports"`: it has no `owner` backlink and appears in `NewestQuestions`.
  - `"the gate accepts stage 1 over nothing"`: `Deployment.check(modelAt(1), {})` passes.
- [ ] **Step 2: Run.** Expected: FAIL, because the modules are missing.
- [ ] **Step 3: Implement** the stage-1 modules and `model.ts` with the interfaces above, and run `Verify.model`
  on `modelAt(1)` in the test file's `beforeAll`.
- [ ] **Step 4: Run the tests, typecheck and lint.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat(qa-archive): stage 1's model, composed by stage`.

### Task 3: The importer

**Files:**
- Create: `examples/qa-archive/src/import/{Stage1Rows.ts,Import.ts,Cursors.ts}`
- Test: `examples/qa-archive/test/import.test.ts`

**Interfaces:**
- Consumes: `readRows` and `dumpDate` (Task 1), and stage 1's commands (Task 2).
- Produces:
  - `importSite(options: { dir: string; stage: number; cutoff: DateTime.Utc; cursors: Cursors }): Effect<ImportReport, ImportFailure, EventStore | Actor.Identifier>`.
  - `type ImportReport = { appended: Record<string, number>; skipped: Record<string, number>; seconds: number; eventsPerSecond: number }`.
- Produces: `Cursors`, kept as a JSON file beside the store target (`data/<target>.cursors.json`), with one
  `{ table: lastDate }` per dump table. `Cursors.file(path)` and `Cursors.memory()`.
- A stage module gains `importers: ReadonlyArray<TableImporter>`. A `TableImporter` is
  `{ table: string; rows: (dir) => Stream<Row>; toCommand: (row, lookup) => Option<CommandCall> }`, where
  `lookup` maps an `seId` to the event id already appended.

- [ ] **Step 1: Write the failing tests** over the Task 1 fixtures, on the memory store:
  - `"imports users, questions and answers up to the cutoff, in date order"`: with the cutoff after every fixture
    row, `appended` is `{ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 }`.
  - `"post content comes from the first revisions, not the Posts snapshot"`: the fixture's `Posts.Body` differs
    from its type-2 revision. The event's body is the revision's.
  - `"an answer to a missing question is skipped and counted"`: `skipped.AnswerPosted` is 1.
  - `"the community user and a deleted owner give no owner backlink"`.
  - `"a cutoff stops the import, and a later cutoff continues it"`: an import at a mid cutoff, then at the full
    one, gives the same store as one import at the full cutoff. Compare the ids from `store.query` of every tag.
  - `"rows dated after the cutoff are not imported"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement the importer.**
  - Merge the stage's tables by date: each table is sorted by `CreationDate` in the dump. Merge them lazily, never
    sorting a whole table in memory.
  - Join `PostHistory` types 1–3 to their post by `PostId`. Revisions come within milliseconds of their post, so
    buffer them in a small window keyed by `PostId`.
  - Skip rows past the cutoff and rows at or before their table's cursor.
  - Save the cursors every 1,000 rows and at the end.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat(qa-archive): the importer, by date, resumable`.

### Task 4: The watermark filter and the resume test

**Files:**
- Create: `examples/qa-archive/src/import/Watermark.ts`
- Test: `examples/qa-archive/test/import.test.ts` (add to it)

**Interfaces:**
- Produces: `isWatermark(table: string, row: Row): boolean`, which `importSite` applies before `toCommand`.
  Watermark rows count as `skipped.watermark`.

- [ ] **Step 1: Find out what a watermark row looks like.**
  - Read the notes published with the 2025 dumps: the Academic Torrents pages of the 2025-06-30 and 2025-12-31
    dumps, and the Archive Team wiki's Stack Exchange page.
  - Write the rule you find into `Watermark.ts`'s header comment, with its source links.
  - If nothing reliable is published, record that, and make `isWatermark` a list of known fake `Id`s, empty by
    default, read from `data/watermarks.json`.
- [ ] **Step 2: Write the failing tests:**
  - `"watermark rows are skipped and counted"`: a fixture row shaped by the rule found.
  - `"an import killed halfway and run again ends the same"`: run `importSite` with an injected failure after the
    5th row (a `TableImporter` wrapper that dies), then again without it. The store's ids and counts equal one
    clean run, and no tag's count is higher.
- [ ] **Step 3: Implement** the filter, and make sure cursors are saved only for rows whose command succeeded.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat(qa-archive): skip watermark rows; resume after a failure`.

### Task 5: The local runner and the gate

**Files:**
- Create: `examples/qa-archive/scripts/stage.ts`
- Create: `examples/qa-archive/src/run/{Stores.ts,Manifest.ts}`
- Test: `examples/qa-archive/test/stage.test.ts`

**Interfaces:**
- Produces: `node scripts/stage.ts --stage <n> --site <dir> --store postgres|sqlite|memory [--cutoff <iso>] [--fresh]`.
  It does these steps in order:
  1. `Deployment.check(modelAt(n), { previous })` against `data/<store>.manifest.json`, if present. A refusal
     prints its findings and exits 1.
  2. The schema: `applyStoreSchema` for Postgres, the layer's own migration for SQLite. Memory needs none.
  3. `importSite` up to the cutoff. The default cutoff is stage n's `cutoff` field.
  4. Write the manifest (`Registry.describe(registryAt(n))`).
  5. Print the `ImportReport`.

  `--fresh` empties the store, its cursors and its manifest first. SQLite and memory are always fresh (the spec's
  call: only Postgres evolves).
- Produces: `storeLayer(store, n): Layer<Store…>` and `Manifest.read(path)` / `Manifest.write(path, model)`.
- A stage module gains `cutoff: string` (an ISO date) and `name: string`.

- [ ] **Step 1: Write the failing tests:**
  - `"stage 1 runs over an empty Postgres store and writes its manifest"`, gated by `GES_PG_URL`
    (`describe.skipIf`), on the fixtures.
  - `"a stage whose registry removes a tag is refused before anything runs"`: a test-only stage 2 drops
    `AnswerPosted`. The run exits with `DeployRefused`'s finding `RegistryIncompatible`, and the store's count is
    unchanged.
  - `"sqlite runs fresh"`: on a temp file.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the runner, using `Postgres.layer(registryAt(n), { tableName: "qa_events", migrate: false })`
  after `applyStoreSchema({ tableName: "qa_events" })`, and `Sqlite.layer` over `@effect/sql-sqlite-node`.
- [ ] **Step 4: Run the tests** with `GES_PG_URL=postgres://postgres:password@localhost:5416/ges`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(qa-archive): the local stage runner, gated like a deploy`.

### Task 6: The benchmarks

**Files:**
- Create: `examples/qa-archive/bench/{run.ts,cases.ts,report.ts,stats.ts}`
- Test: `examples/qa-archive/test/bench.test.ts`

**Interfaces:**
- Consumes: the stage's queries (Task 2), `storeLayer` (Task 5), and `Queries.FoldCache.memory`.
- Produces: `node bench/run.ts --stage <n> --store <s> [--out results/stage-<n>/]`. It writes
  `results/stage-<n>/<store>.json` and appends a section to `results/stage-<n>/README.md`.
- Produces: `cases(n, sample)`: the timed cases, each `{ query, kind: "lineage"|"tag"|"tag + payload"|"fold", params }`.
  The params are sampled from the store: the 5 questions with the most answers, the 5 busiest tags and the 5 most
  active users, plus 5 random ones of each. Seeded, so the sample repeats.
- The modes, as in `packages/causalog/bench/runtime`'s method:
  - cold: the first run on a new store layer;
  - warm: the median of 20 runs after it;
  - cached: `FoldCache.memory()` provided, the median of 20 runs after one priming run, with the outcome recorded.
  - p50, p99 (`percentile` copied into `bench/stats.ts`) and the events counted where the answer shows them.
- Produces: the report's header, holding the machine (`os`, `cpus`, `node`, Postgres version), the commit, the
  site, the cutoff and the `ImportReport`.

- [ ] **Step 1: Write the failing tests:**
  - `"the report holds every case in every mode"`: on the memory store with the fixtures, the JSON has
    `cases.length × 3` rows, each with `p50 ≥ 0` and the mode.
  - `"a tag feed past its bound is reported, not thrown"` (Review Focus 5): with `bound` set to 2 in a test copy,
    the row has `outcome: "QueryBoundExceeded"`, and the run continues.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `run.ts`, `cases.ts` and `report.ts`.
- [ ] **Step 4: Run the tests.** Expected: PASS. Then run it once against Postgres on the fixtures, and commit
  nothing from that run.
- [ ] **Step 5: Commit:** `feat(qa-archive): benchmarks per stage and store`.

### Task 7: The site

**Files:**
- Create: `examples/qa-archive/src/site/{Layout.ts,Cost.ts,Router.ts,pages/{Home.ts,Question.ts,Tag.ts,User.ts}}`
- Create: `examples/qa-archive/src/site/style.ts` (the page CSS, built from `design/_kit/kit.css`'s tokens and
  classes, with the font left out)
- Create: `examples/qa-archive/src/stages/1-qa/pages.ts`
- Test: `examples/qa-archive/test/site.test.ts`

**Interfaces:**
- Produces: `route(request: HttpServerRequest, stage: number): Effect<Option<HttpServerResponse>, never, EventStoreReader | FoldCache>`.
  It returns `None` for paths outside `/`, `/q/:id`, `/tags/:tag` and `/users/:id`.
- Produces: `timed<A>(section: string, kind: Kind, run: Effect<A, E, R>): Effect<[A, Cost], E, R>`.
  `type Cost = { section; kind; ms: number; cache?: "miss"|"advanced"|"refold"|"dropped"|"behind" }`. It reads
  `foldCache.outcome` from the run's `Queries.run` span with an in-process `Tracer` (the gap is #552).
- Produces: `layout({ title, stage, body, costs }): string`. It draws the bar with the stage badge (3A), the body,
  the foot's one-line total (2B), and the credit line.
- A stage module gains `pages`: a function of the page and the post, giving the extra sections that stage adds to
  it. Stage 1 adds none. "New in stage N" marks only the newest stage's sections.
- HTML escaping goes through one `escape(s: string): string`, used for every interpolated value.

- [ ] **Step 1: Write the failing tests:** render the pages over the memory store with the fixtures imported.
  - `"the question page shows the thread in one column, with a cost chip per section"`: the HTML has the title,
    the 3 posts in order, two chips whose kind is `lineage`, and the total "N queries · X ms".
  - `"every page carries the credit line and links the original post"`: `href` is
    `https://<site>/q/<seId>`, and the author is linked.
  - `"the bar shows the stage"`: "Stage 1 of 6 · questions and answers".
  - `"a deleted owner reads 'a deleted user'"` (Review Focus 1).
  - `"text is escaped"`: a fixture title holding `<script>` comes out as `&lt;script&gt;`.
  - `"a tag past its bound shows the newest N, not an error"` (Review Focus 5): the status is 200, and the page
    has the note.
  - `"unknown paths fall through"`: `route` returns `None` for `/queries/NewestQuestions`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement the pages** against `design/qa-archive/qa-archive.html`'s 1A, 2B and 3A frames, using
  the kit's class names. Score columns arrive in stage 2, so stage 1 shows answer counts instead.
- [ ] **Step 4: Run the tests.** Expected: PASS. Open `/q/<id>` from `alchemy dev` (Task 8) and compare it with
  the mockup by eye before you hand back.
- [ ] **Step 5: Commit:** `feat(qa-archive): the read-only site, with its costs and stage`.

### Task 8: The Worker, the deploy and the README

**Files:**
- Create: `examples/qa-archive/alchemy.run.ts`
- Create: `examples/qa-archive/src/worker/{Worker.ts,Db.ts}`
- Create: `examples/qa-archive/test/{dev.test.ts,deployed.test.ts}`
- Create: `examples/qa-archive/README.md`
- Modify: `examples/README.md`, if it exists, or the docs page that lists the examples, if one does

**Interfaces:**
- Consumes: `apiAt` (Task 2), `route` (Task 7), and `Causalog.gate` / `Causalog.StoreSchema` (as
  `examples/company/alchemy.run.ts` does).
- Produces: the stack `QaArchive`, with `STAGE` (default `1`) read from the environment.
  - The Worker's `fetch` is `route(...)` first; otherwise it is `serve(apiAt(STAGE), { store, rpc: false, mcp: false }).fetch`.
  - The store comes from `CausalogCloudflare.postgres(QaDb, { registry: registryAt(STAGE), tableName: "qa_events" })`.
  - `QaDb` is a `Cloudflare.Hyperdrive.Connection` over `GES_DATABASE_URL`. Its dev origin is `compose.yaml`'s
    PG16, as in `examples/company/src/Db.ts`.
  - One `FoldCache.memory()` per isolate, built at Worker construction, so it hits across requests.
- Produces: `deployed.test.ts`, gated by `GES_QA_URL`. It times `/`, a question page, a tag page and a user page
  over the network, 20 times each, and writes `results/stage-<n>/deployed.json`.

- [ ] **Step 1: Write the failing test** `dev.test.ts`, gated by `GES_ALCHEMY_DEV=1` and copied from
  `examples/company/test/dev.test.ts`'s spawn-and-wait pattern:
  - `GET /` answers 200 with the stage badge;
  - `POST /queries/NewestQuestions` answers 200;
  - `POST /commands/ImportUser` answers 404, since there are no commands.
- [ ] **Step 2: Run** with `GES_ALCHEMY_DEV=1`, after `docker compose up -d` and a fixture import into PG16
  through `scripts/stage.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `alchemy.run.ts`, `Worker.ts` and `Db.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Write `README.md`**, in this order:
  1. What it is, and the two goals.
  2. The stages table: stage 1 built, 2–6 planned.
  3. Getting a dump: the archive.org item and the torrent. Name the small site you chose. Unpack it with
     `nx -p p7zip 7z x`, into `data/<site>/`.
  4. Running locally: `docker compose up -d`, `scripts/stage.ts`, `bench/run.ts`, and `alchemy dev`.
  5. Deploying: the Cloudflare paid Workers plan, a Neon project, `GES_DATABASE_URL`,
     `pnpm exec alchemy deploy --stage <you>`, importing into Neon with `scripts/stage.ts --store postgres` and
     `GES_PG_URL` set to Neon's direct URL, the deployed benchmark, then `alchemy destroy`.
  6. Moving to the next stage: `STAGE=n` for the runner and the deploy, and what the gate refuses.
  7. The workarounds for #550, #551 and #552.
  8. Credits and licence.

  Write output and commands as `text` or `sh` blocks: `ts` blocks are type-checked.
- [ ] **Step 6: Choose the development site.** Pick one under about 10 MB with bounties, closes and edits in use,
  and record it in the README. Run stage 1 and the benchmarks on it locally, and commit
  `results/stage-1/{README.md,memory.json,sqlite.json,postgres.json}`.
- [ ] **Step 7: Run the repo's checks:** `pnpm typecheck && pnpm lint && pnpm test` and `pnpm docs:examples`.
  Expected: PASS.
- [ ] **Step 8: Commit:** `feat(qa-archive): the Worker, its deploy and the README`.
