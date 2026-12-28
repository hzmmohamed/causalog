# The shipping company on Cloudflare

The 0.1 example of [`docs/architecture/alchemy-integration.md`](../../docs/architecture/alchemy-integration.md) §3.4,
as DEP01 deploys it: one Cloudflare Worker serving the model's generated API (HTTP with OpenAPI, RPC and MCP, through
`CausalogCloudflare.serve`) over the Postgres store on Neon, reached through Hyperdrive and wired by Alchemy, with the
model's `Causalog.Gate` (the core's `Deployment.check` as a Resource) and the store's `Causalog.StoreSchema`
applied before it.

| File | What |
|---|---|
| `alchemy.run.ts` | The stack: `Causalog.Gate`, `Causalog.StoreSchema` and the Worker, with Alchemy's local state |
| `src/Company.ts` | The model and `CompanyApi`, what the Worker exposes (below) |
| `src/Day.ts` | A day at the Cairo East depot: the calls the in-browser demo runs, step by step |
| `src/Story.ts` | The demo's state after each step: the DAG's events, each call's outcome, the queries' answers |
| `src/Requests.ts` | The demo's command card: a call as TypeScript, as the HTTP request and as the MCP tool call |
| `src/Checks.ts` | What `Verify.model` checks the model with, and `OfflineCases`, the model the demo's last step breaks |
| `src/Db.ts` | The Hyperdrive connection: deployed over `GES_DATABASE_URL` (Neon), its `dev` origin `compose.yaml`'s Postgres 16 |
| `src/Api.ts` | The Worker: `CausalogCloudflare.layerPostgres` binds the connection; `CausalogCloudflare.serve` serves `CompanyApi` on one `fetch`, with the store per request and the courier from a header |
| `src/live/Gate.ts` | The offline switch of a device in the live demo: its port to the hub, shut while the device is "offline" |
| `src/live/Link.ts` | The live demo's wiring: the hub, and the devices' stores with the RPC link to the hub behind an offline gate |
| `src/live/Network.ts` | The live demo's network: a dispatcher console and two courier phones, each with its own store, syncing through the hub |
| `src/live/Seed.ts` | The live demo's start: the Cairo East depot, two couriers, seven packages, a shift, a scan and a case, held by every device |
| `src/live/Rules.ts` | The rules a merge breaks, checked at each event of a store: the banner the live demo shows |
| `src/live/Views.ts` | What each pane of the live demo shows, as plain data: the tables, the footers, the timeline and the banner |
| `src/live/Session.ts` | The live demo as the docs page drives it: a seeded network behind plain promises, its state pushed on change |
| `src/live/Inputs.ts` | What the live demo's buttons send: the ids a command's input names, found among a device's events |
| `test/day.test.ts` | The day on the memory store: one refusal, and the queries the demo shows |
| `test/story.test.ts` | The demo's state per step, as the mockups draw it, and the command card's three tabs |
| `test/verify.test.ts` | `Verify.model`: the model keeps its rules; `OfflineCases` breaks `OneOpenCasePerScan` under merge |
| `test/browser.test.ts` | The day, the live network and `Verify.model`, bundled by Vite for the browser, run without Node (what the demo needs) |
| `test/live-link.test.ts` | A device's own store pushes to an in-page hub through the real sync path, and a gate cuts it off mid-push |
| `test/live-network.test.ts` | The live network: a dispatcher and two courier phones, each with its own store, syncing through an in-page hub |
| `test/live-rules.test.ts` | The merge break the live demo finds: the safe model keeps cases online, the unsafe one opens two cases about one scan |
| `test/live-session.test.ts` | The live demo's session behind plain promises: seeded, its state pushed on change, its inputs built from a device's events |
| `test/live-views.test.ts` | What each live pane shows of the events a device holds, in the words of the design page |
| `test/dev.test.ts` | Starts `alchemy dev`; the generated HTTP client and an MCP client run the same commands and query on the Worker |
| `test/smoke.test.ts` | The same against a deployed Worker (`GES_SMOKE_URL`), timing each call: what the deploy workflow runs |
| `test/round-trips.test.ts` | DR-19's measurement: the store's round trips per command on the wire, against `GES_MEASURE_URL` |

## The model

A synthetic shipping company, with no aggregates: every fact is an event, and its backlinks are its parents.

| Domain | Event | Backlinks | Command |
|---|---|---|---|
| Org | `DepotOpened` | | `DepotOpened` (a record: `Command.record`) |
| Org | `CourierOnboarded` | `depot` | `CourierOnboarded` (a record: `Command.record`) |
| Shipping | `PackageRegistered` | | `PackageRegistered` (a record: `Command.record`) |
| Shipping | `PackageAssigned` | `package`, `courier` | `AssignPackage` (online; requires the package unassigned) |
| Shipping | `ShiftStarted` | `courier` | `ShiftStarted` (a record: `Command.record`) |
| Shipping | `PackageScanned` | `assignment`, `shift` | `ScanPackage` (the courier from the request) |
| Cases | `CaseOpened` | `about` (a scan) | `OpenCase` (online; requires no open case about the scan) |
| Cases | `CaseResolved` | `case` | `ResolveCase` (requires the case open) |

A record is the command derived from its event (`Command.record(tag, { offline })`): named by the tag, its input
the event's payload fields and backlinks, appending that one event under the tag in camel case (`courierOnboarded`).

Queries: `CurrentAssignment`, `Scans` and `PackageTimeline` of a package, `CasesAboutScan`, `CasesByDepot` (the cases
about scans on its couriers' shifts) and `CaseResolution`. Rules: `OneAssignmentPerPackage`, `OneOpenCasePerScan`
(both declared `underMerge: "needsCoordination"`: their commands run online) and `AResolvedCaseStaysResolved`. Everything runs in a browser too:
`test/browser.test.ts` bundles the day, the live network and `Verify.model` for one and runs them without Node. Two lazy imports of
`node:fs/promises` remain in the bundle, behind options the demo does not use: Verify's rule lock file (`lock:`)
and the domain map's baseline.

No environment variable is written by hand: the Worker reaches Postgres through the Hyperdrive binding Alchemy
declares, and `alchemy dev` emulates it against the `dev` origin.

## Run it

At the repository root, `docker compose up -d`, then here:

```sh
pnpm dev                     # alchemy dev: workerd at http://localhost:1337
GES_ALCHEMY_DEV=1 pnpm test  # the same, driven by the test (it applies the store's schema first)
```

The store in a Worker is `Postgres.layerServerless`: no DDL and no LISTEN, the layout is the deploy step's, so before the
first request the stack's `Causalog.StoreSchema` applies it (`alchemy dev` too, over the `dev` origin). What the Worker serves:

| Route | Surface |
|---|---|
| `POST /commands/{name}`, `POST /queries/{name}` | HTTP endpoints, JSON in and out, one per command and query above |
| `GET /openapi.json` | their OpenAPI document |
| `POST /rpc` | the RPC group, for `Api.clientHttp(CompanyApi, { baseUrl })` |
| `POST /mcp` | the MCP tools, for any MCP client (`McpClient.http`) |

The courier who scans comes from the `x-courier` header (the Worker's request context; authentication is 0.2). A
command's response carries its commit token in the `causalog-commit-token` header.

```sh
curl -X POST localhost:1337/commands/DepotOpened -d '{"name":"Cairo East","city":"Cairo"}'
#   causalog-commit-token: <position>     {"ids":{"depotOpened":"<depot>"},"all":[…],…,"position":"<position>"}
curl -X POST localhost:1337/commands/CourierOnboarded -d '{"depot":"<depot>","name":"Ada"}'          # → <courier>
curl -X POST localhost:1337/commands/PackageRegistered -d '{"ref":"PKG-1"}'                            # → <package>
curl -X POST localhost:1337/commands/AssignPackage -d '{"package":"<package>","courier":"<courier>"}' # → <assignment>
curl -X POST localhost:1337/commands/ShiftStarted -d '{"courier":"<courier>","day":"2026-12-12","everySeconds":30}'
curl -X POST localhost:1337/commands/ScanPackage -H 'x-courier: Ada' \
  -d '{"assignment":"<assignment>","shift":"<shift>","at":"Cairo"}'
curl -X POST localhost:1337/queries/Scans -d '{"pkg":"<package>"}'
#   {"value":[{"id":"<scan>","at":"Cairo","by":"Ada"}],"position":"<position>"}
```

## Deploy it

`.github/workflows/deploy-smoke.yml` (run by hand, `workflow_dispatch`) deploys this stack once to Cloudflare and
Neon (DEP01): it creates a Neon project for the run, measures DR-19's round trips against it, runs
`GES_DATABASE_URL=<neon> alchemy deploy --stage smoke-<run>`, runs `test/smoke.test.ts` against the Worker's URL,
then always runs `alchemy destroy`, deletes the Neon project and checks that nothing named after the run is left.
It needs the repository secrets `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (Workers Scripts edit, Hyperdrive
edit, Account settings read) and `NEON_API_KEY`. There is no standing deployment.

Alchemy sends usage telemetry unless `DO_NOT_TRACK` is set; the test sets it.

Dependencies: `alchemy`, `@alchemy.run/cloudflare` (which brings `workerd`) and `@effect/platform-node` (the
Alchemy CLI's peer under Node) are dev dependencies here (DR-16); nothing needs `wrangler`.
