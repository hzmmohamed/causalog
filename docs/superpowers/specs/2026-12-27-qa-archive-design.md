# The Q&A archive: a data-heavy example, built in stages over real data

Status: approved by the owner (2026-12-27); the screens are decided by mockups before any UI code.

## Intent

Every example so far is small and synthetic. `bench/runtime` times append and three query shapes on the library
fixture: four tags, loans spread evenly, lineage one hop deep. `examples/company` is a scripted day at one depot.
Neither can show what real skew, deep chains, wide folds or years of history cost, and neither shows a model
**growing**.

The owner wants one example that does both:

1. **Benchmark** the package and its kinds of query on real, data-heavy history, locally and deployed.
2. **Show how the software evolves.** The domain model grows feature by feature, as a real team would grow it, and
   adding a feature is easy.

The data is a real Stack Exchange dump (CC BY-SA 4.0), replayed as events in its own time order. The example
grows in stages. **Each stage is deployed over the store the stage before it filled**, real data included, so its
registry revision, its migrations and the deploy gate are proven on real data, not described. A small read-only
site shows what each stage added, and every page shows what its queries cost.

Success:
- From a clean checkout, someone runs stage 1 against a small site, then each later stage over the same store,
  and gets a benchmark report per stage.
- They deploy the same stages to Cloudflare with the README.
- They browse the site and see each stage's feature appear.
- Each stage's diff is small and reads like a feature PR.

## Goals

- **The importer.** It reads a site's dump (the 7z of XML files: `Posts`, `Users`, `Votes`, `Comments`,
  `PostHistory`, `Tags`, `Badges`, `PostLinks`) and replays it in `CreationDate` order as events through the
  model's commands.
  - It is bounded by a cutoff date, so a stage imports history up to its own cutoff.
  - **It backfills** (owner's choice). When a stage starts reading a table, it imports that table's rows from the
    site's beginning up to the stage's cutoff, not only those after the last cutoff. So a vote from years before
    arrives as a late event with its old date, the way a team imports legacy data. The fold cache's refold of late
    events is then exercised on real data, and every stage's benchmark runs on complete history.
  - It is resumable, with one cursor per dump table kept in the store's own events or beside the store, so a
    stopped import continues where each table stopped.
  - **Post content comes from `PostHistory`'s initial revisions** (types 1–3: title, body, tags), not from
    `Posts`, which holds each post as of the dump date. Stage 1 then shows the text a post had when it was asked,
    and stage 4's edits move it forward. `Posts` gives the structure: type, parent, owner, dates.
  - It drops the fake "watermark" rows that Stack Exchange put into some 2025 dumps.
  - It streams the XML and never loads a whole file.
- **Six stages, following the real site's features.** Each one is a registry revision, its commands and queries,
  its site pages, and its benchmark queries:

  | Stage | Adds | Dump tables it reads |
  |---|---|---|
  | 1 | Users; questions and answers; tags as the dump stores them (one string, `<a><b>`) | `Users`, `Posts`, `PostHistory` (initial revisions) |
  | 2 | Votes and scores; the accepted answer; tags fixed into a list (a **revision of an existing tag** with a read-time migration) | `Votes` |
  | 3 | Comments | `Comments` |
  | 4 | Edits and the revision history of a post | `PostHistory` (edit types) |
  | 5 | Closing, reopening, duplicates | `PostHistory` (close types), `PostLinks` |
  | 6 | Bounties | `Votes` (bounty start and close) |

  The stage list is my call (below). Whatever the final list:
  - at least one stage revises an existing tag with a read-time migration (stage 2's tag list);
  - a backlink migration (`addBacklink`) is shown only if a stage needs one naturally. Stage 1 must not ship a
    planted mistake just so a later stage can fix it (the anti-goal on rewriting history). If none needs one, the
    README says so, and the docs' own backlink-migration example stays the reference;
  - every stage passes `Causalog.gate` against the stage before it.
- **Running each stage over the last.** A stage's step is:
  1. Its gate checks the new model against the deployed registry.
  2. `StoreSchema` applies.
  3. The importer continues to the stage's cutoff.
  4. The benchmarks run.

  The same runs locally (Postgres in `compose.yaml`) and deployed.
- **Benchmarks per stage.** The query kinds a Q&A site needs, each run on the stores and in the modes below. The
  report is per stage, in Markdown and JSON, under the example's `results/`, with the machine and the commit. The
  timed queries:
  - a question with its answers and comments (lineage);
  - a tag's feed (tag plus payload);
  - a user's reputation (a wide fold);
  - hot questions (counts over a window);
  - a post's revision history (stage 4 on).

  Each runs cold, warm and with the fold cache (`Queries.FoldCache.memory`). The stores are SQLite and Postgres,
  plus memory on the small site. The same report also times the import's append throughput through commands.
- **The read-only site.** Pages the Worker renders itself (owner's choice: no front-end framework, no bundler),
  next to the generated API on the same `fetch`:
  - `/` (newest and hot questions)
  - `/q/:id` (a question with its answers, and later its comments, votes, history and close state)
  - `/tags/:tag`
  - `/users/:id`

  Every page ends with a footer showing each query it ran, the query's kind, its time and the fold cache's outcome,
  plus the events it read once the library reports that (see "Gaps in the library"). A stage's feature shows as a new part of a page. Every post links its original on
  the source site, with its author, as CC BY-SA requires.
- **Deploying.** Alchemy, as `examples/company` does: a Cloudflare Worker over Neon Postgres through Hyperdrive,
  with `Causalog.gate` and `Causalog.StoreSchema` before it.
  - The README walks through it from clone to a deployed URL: accounts, the secrets to set, `alchemy deploy`,
    importing into the deployed store, moving to the next stage, and `alchemy destroy`.
  - **The Worker exposes queries only.** There is no sign-in, so no command is served. The import runs from the
    operator's machine straight to Neon over the migration URL, and the README gives that step.
  - **Cloudflare's paid Workers plan** (owner's choice): the free plan's ~10 ms of CPU per request can't fold a
    user's reputation or the hot list. The README names the requirement.
  - **The deployed benchmark** is a script that times the pages and the API over the network against the deployed
    URL, as `examples/company`'s `smoke.test.ts` does. The pages' own footers are the in-Worker numbers. Both go in
    the stage's report.
  - Neon's free tier caps storage at about 0.5 GB, so the deployed run holds the small site. The large benchmarks
    run locally.

## Non-goals

- Writing through the site: it is read-only. Import goes through the model's commands, not through pages.
- Sign-in, actors and permissions.
- Live updates. A live site on `@causalog/atom` may come later as a seventh stage.
- Full-text search.
- Faithfulness to every Stack Exchange feature: badges, review queues, chat and migrations between sites are out.
- Sync and devices: they have their own benchmarks (PF02).

## Anti-goals (failures even if it runs)

- **Looking like Stack Exchange.** Their name, logo or styles. The site is plainly "a Q&A archive", and credits its
  source on every page.
- Dump data in the repository. Only scripts and results go in; the README says where to download a dump.
- Benchmarks that only one machine can run. A small site and `compose.yaml` must be enough to reproduce a report.
- A stage that rewrites history to make the next one easier. Each stage only adds, revises through migrations, or
  retires, as a real deploy would.
- Example code that teaches another way than the guide does: definitions from `Model.kit`, ids through `Id("Tag")`
  (`AGENTS.md`).

## Constraints

- The repository's rules (`AGENTS.md`):
  - docs code is checked;
  - no RouteLab domain;
  - the vocabulary of `docs/decisions/2026-12-domains-and-vocabulary.md`;
  - `examples/**` is private and needs no changeset.
- **The API is still being renamed.** G4 (10 issues) and G6 (6 issues) follow G3d, so the example is updated with
  each rename. The factory's blocks already scope `examples/**`, so each renaming PR carries the example along.
- **The metered link.** Development uses one small site of a few MB. The README marks the larger downloads, and
  the benchmark for a mid-size site runs on an unmetered link.
- **Votes in the dump carry a date only**, not a time, and no voter, except for bounties. Events made from votes
  are stamped at their day, and the importer orders them within a day by their `Id`.
- **Neon's free tier** limits the deployed store, as above.
- **Stack Exchange's dates are UTC** with millisecond precision. Event ids follow the store's rules.

## Approaches considered

### The data

1. **A Stack Exchange dump replayed as events (chosen by the owner).** It has deep lineage (question ← answer ←
   comment, votes on posts), real skew and real timestamps, and its sites range from a few MB to tens of GB. Its
   `PostHistory` is the history of the domain itself. The costs are an importer and a download.
2. **GH Archive.** It is already events and has no size limit, but its lineage is shallow: most events point only
   at a repository.
3. **A generator of our own.** It gives full control and needs no download, but it measures only the shapes we
   chose.

### The evolution

1. **Run (chosen by the owner).** Each stage deploys over the store the stage before it filled. The migrations and
   the gate are tested on real data.
2. **Shown.** Each stage is a folder or tag run from empty, and the diffs are the story. It is cheaper but proves
   nothing about evolving a live store.

### The site

1. **Pages the Worker renders (chosen by the owner).** Its queries run in-process and every page shows their
   timings. It is the least code, and a rename shows up as a type error in one place. It is static between clicks.
2. **A static app on the generated HTTP client.** It shows the client as an outside app uses it, but its timings
   include the network and it needs a bundler.
3. **A live app on `@causalog/atom`.** It shows live queries but is the most code and the most exposed to renames.
   It is kept as a possible stage 7.

## Decided by the owner

- The data: a real Stack Exchange dump.
- The evolution is run: each stage over the last stage's data, deployed as well as locally.
- A small read-only site, rendered by the Worker.
- A deploy README.
- Mockups of the pages before any UI code (the owner's standing rule).

## My calls (the owner may overturn them)

- **Name and place:** `examples/qa-archive`. The name says what it is without the source's brand.
- **The stage list** above follows the order in which the real sites gained these features. It makes stage 2
  carry the first revision and migration.
- **How a stage is kept:** one folder per stage (`stages/1-qa/` … `stages/6-bounties/`), each holding only that
  stage's model delta, pages and benchmark queries. The model at stage N is the composition of stages 1..N, and
  `alchemy.run.ts` takes the stage as a parameter (`STAGE=3`).
  - So all stages are on `main` at once, and each one's diff is a folder.
  - The alternative, one folder edited in place with a git tag per stage, hides earlier stages from the type
    checker and from the renames.
- **Import through commands**, mostly `Command.record`, so the append throughput measured is what an app sees. A
  stage's real rule (for example, an accepted answer belongs to its question) is a requirement.
- **Ids:** each event names its source id among its `oneFactPer` fields (for example `seId`), so a re-run or a
  resumed import is idempotent.
- **The small site for development:** one under about 10 MB that has bounties, closes and edits. The builder picks
  it and records which in the README.
- **Which stores evolve:** the stage-over-stage chain, with its gate, runs on Postgres, locally and deployed.
  SQLite and memory are filled fresh to each stage's cutoff, only to compare timings at the same data; the report
  marks them as fresh.
- **The benchmark harness:** the example's own `bench/` script, reusing `packages/causalog/bench/runtime`'s
  method (warm-up, medians of three, cold and warm), not its fixture. It is not wired into CI's nightly job until
  the owner asks.

## Gaps in the library (owner's choice: issues, with workarounds meanwhile)

Each becomes a factory issue. The example works around it inside `examples/**` until the issue lands, and the
README names each workaround:

1. **A registry can't gain a domain or tag after `Registry.define`.** Workaround: each stage exports its domain
   fragments, and one composition file spreads stages 1..N into a single `define`, then applies the stages'
   evolutions (`revisePayload`, `addBacklink`) in order. The plan's first task checks that the gate accepts the
   result.
2. **`Command.record` can't take a past `occurredAt`.** Workaround: the import commands are `Command.make`s that
   take the row's `CreationDate` as input and pass it to `chain.add(…, { occurredAt })`, which a handler's draft
   accepts. No fixed `Clock` is needed (found while planning).
3. **`Queries.run` doesn't report the events it read or the fold cache's outcome**, except as span annotations.
   Workaround: the footer reads the fold cache's outcome from the run's span with an in-process tracer, and leaves
   out the events read until the issue lands. `{ explain: true }` isn't used for the timed run, because it would
   distort the timings.

## Left to the builder

- The XML streaming parser and how 7z is opened (a dev-shell tool such as `p7zip`, or a library).
- Chain sizes in the importer, and its batching.
- Each stage's exact cutoff date (somewhere in the site's history that has the stage's feature in use).
- How the watermark rows are recognised, from what is published about them.
- The pages' markup and styling, within the chosen mockups.
- The shape of the report files.
