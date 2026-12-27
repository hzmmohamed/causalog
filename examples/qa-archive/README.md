# The Q&A archive: causalog on real history, built in stages

A question-and-answer site's public dump, replayed as events in the order things happened, through the model's
commands. The archive has two goals:

1. **Benchmark** causalog and its kinds of query on real history, with its skew, its deep threads and years of
   dates, on memory, SQLite and Postgres, locally and deployed.
2. **Show a model growing.** The domain grows feature by feature, as a team would grow it. Each stage is deployed
   over the store the stage before it filled, so its registry revision and the deploy gate are proven on real data.

A small read-only site shows what each stage added, and every page shows what its queries cost. The design is
[`docs/superpowers/specs/2026-12-27-qa-archive-design.md`](../../docs/superpowers/specs/2026-12-27-qa-archive-design.md),
and the screens are [`design/qa-archive/`](../../design/qa-archive/decision.md).

## The stages

| Stage | Adds | Dump tables it reads | State |
|---|---|---|---|
| 1 | Users; questions and answers; tags as the dump stores them (one string, `<a><b>`) | `Users`, `Posts`, `PostHistory` (initial revisions) | built |
| 2 | Votes and scores; the accepted answer; tags revised into a list, read through a migration | `Votes` | planned |
| 3 | Comments | `Comments` | planned |
| 4 | Edits and the revision history of a post | `PostHistory` (edit types) | planned |
| 5 | Closing, reopening, duplicates | `PostHistory` (close types), `PostLinks` | planned |
| 6 | Bounties | `Votes` (bounty start and close) | planned |

Each stage is a folder, `src/stages/<n>-<name>/`: its registry fragment, its commands, its queries and what it adds
to the pages. `src/model.ts` composes stages 1..n into one registry and one model.

## Getting a dump

The dumps are on archive.org, item [`stackexchange_20251231`](https://archive.org/details/stackexchange_20251231),
and as a torrent from [Academic Torrents](https://academictorrents.com/details/0d1d597fa7809f0e85f127b5eb3088219ddbad39).
Each site is one 7z of XML files.

The development site is **coffee** (`coffee.stackexchange.com.7z`, 5.4 MB): eleven years of history (2015–2025),
with bounties, closes and edits in use, so every planned stage has something to import. Its stage-1 cutoff is
31 Dec 2017. Download and unpack it into the git-ignored `data/`:

```sh
mkdir -p data/coffee
curl -L -o data/coffee.7z https://archive.org/download/stackexchange_20251231/stackexchange_20251231/coffee.stackexchange.com.7z
(cd data/coffee && nx -p p7zip 7z x ../coffee.7z)   # or any 7z tool
```

Any site works the same way. The larger ones are large: a mid-size site is hundreds of MB, and Stack Overflow's
posts alone are tens of GB. Download those on an unmetered link. Dump data is never committed.

## Running locally

From the repository root, start the Postgres servers, then work in this folder:

```sh
docker compose up -d
cd examples/qa-archive
export GES_PG_URL=postgres://postgres:password@localhost:5416/ges

node scripts/stage.ts --stage 1 --site data/coffee --store postgres --fresh   # gate, schema, import, manifest
node scripts/stage.ts --stage 1 --site data/coffee --store sqlite             # SQLite is always filled fresh
node bench/run.ts --stage 1 --store postgres                                   # and sqlite, memory
pnpm dev                                                                       # alchemy dev: the site on workerd
```

`scripts/stage.ts` does what a deploy does, in order:

1. It runs the gate (`Deployment.check`) against the store's last manifest (`data/<target>.manifest.json`). A
   refusal prints its findings and exits 1, before anything else runs. The target is `sqlite`, `memory`, or
   `postgres-<hash>` of the database and table, so a local database and Neon keep their own files.
2. It applies the layout: `Postgres.migrate` for Postgres; SQLite migrates its own file.
3. It imports up to the stage's cutoff, or `--cutoff <iso>`.
4. It writes the manifest and prints the import's report.

The import is resumable. Each table's cursor is kept in `data/<target>.cursors.json`, and a stopped import goes on
from where each table stopped. A store emptied outside the runner has its cursors reset, and is imported again. Every event names its row's `Id` as its fact key, so a row imported twice is appended
once. The importer:

- reads each table in date order (the dump's files aren't), without loading a file;
- takes a post's text from its first revisions in `PostHistory`, not from `Posts`, which holds it as of the dump;
- resolves a post's owner and question from the dump, not from how far the import has got, so every run appends
  the same events. An owner who registered after their post is imported just before it, and an answer older than
  its question is left out;
- skips the known "watermark" rows (`src/import/Watermark.ts`, with its sources), and answers whose question was
  deleted, counting both.

`bench/run.ts` writes `results/stage-<n>/<store>.json` and the store's section of `results/stage-<n>/README.md`. It
times every case cold, warm (p50 and p99 of 20 runs) and with `Queries.FoldCache.layerMemory()`.

Stage 1's report is [`results/stage-1/README.md`](results/stage-1/README.md). The headline, as warm p50 over coffee
up to 2017, is:

| Kind | Query | memory | SQLite | Postgres 16 |
|---|---|---|---|---|
| lineage | `QuestionThread` | 0.778 ms | 2.14 ms | 1.68 ms |
| tag | `NewestQuestions` (newest 30) | 3.45 ms | 14.4 ms | 12.1 ms |
| tag + payload | `NewestQuestions` and the tag, in process | 3.13 ms | 12.1 ms | 11 ms |
| fold | `UserActivity` | 0.76 ms | 4.65 ms | 1.2 ms |

With the fold cache, every case answers in under a millisecond.

## Deploying

The site runs as a Cloudflare Worker over a Neon Postgres, through Hyperdrive, wired by Alchemy as
`examples/company` is. You need:

- **A Cloudflare account on the paid Workers plan.** The free plan's 10 ms of CPU per request can't fold a list of
  every question.
- **A Neon project.** The free tier holds about 0.5 GB, enough for the small sites; run the large benchmarks
  locally. Take its connection string.

```sh
export GES_DATABASE_URL='postgres://…neon.tech/neondb?sslmode=require'
QA_STAGE=1 pnpm exec alchemy deploy --stage <you>     # the gate, the schema, the Worker; prints its URL
```

The Worker serves queries only. There is no sign-in, so it serves no command (`POST /commands/…` answers 404). The
import runs from your machine, straight to Neon, through the runner:

```sh
GES_PG_URL="$GES_DATABASE_URL" node scripts/stage.ts --stage 1 --site data/coffee --store postgres
GES_QA_URL=https://<the Worker's URL> QA_STAGE=1 pnpm test deployed      # results/stage-1/deployed.json
pnpm exec alchemy destroy --stage <you>                                    # when you're done
```

The deployed benchmark times the site's pages over the network. The pages' own cost chips are the numbers inside
the Worker.

## Moving to the next stage

Run the next stage over the same Postgres store:

```sh
node scripts/stage.ts --stage 2 --site data/coffee --store postgres
QA_STAGE=2 pnpm exec alchemy deploy --stage <you>
```

Its gate checks the new registry against the deployed one. It refuses a stage that removes a tag, or that changes
one in a way the stored events can't be read through (`RegistryIncompatible`), and nothing runs. A stage changes a
stored tag only through the registry's evolutions, `revisePayload` and `addBacklink`. SQLite and memory are filled
fresh at each stage, so their numbers compare stores at the same data.

## Workarounds, until the library has these

- **#550: a registry can't gain a domain or a tag after `Registry.define`.** Each stage exports its fragment, and
  `src/model.ts` spreads stages 1..n into one `define`. A store also types its reads only by a registry with the
  same definitions. So stage 1's registry is its kit's own, and a later stage's commands and queries come from a kit
  over the stage's registry.
- **#551: `Command.record` can't take a past `occurredAt`.** The import commands are `Command.make`s that take the
  row's date as `at`, and pass it to `chain.add(…, { occurredAt })`.
- **#552: `Queries.run` doesn't report the events it read or the fold cache's outcome**, except as span attributes.
  The pages and the benchmarks run their queries under a tracer that keeps the `Queries.run` spans and reads
  `foldCache.outcome` from them (`src/Spans.ts`). The events read join the chips when the issue lands.

Two more limits shape stage 1:

- **A fold is built without the query's parameters,** so a query can't take a `limit`.
- **The SQL stores can't test a substring of a string field.**

So stage 1 has no tag-feed query: the tag page reads every question and keeps the tag's questions in process. Stage
2 revises tags into a list, and a tag's feed becomes a store-side `in` query.

## Credits and licence

The data is the coffee site's, from the [Stack Exchange network](https://stackexchange.com), under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Every page of the site names its source, and links
each post to its original and each author to their profile. The fixtures in `test/fixtures/` are invented. The
code is MIT, as the repository is.
