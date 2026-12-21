# Live demo: the shipping company on several devices

Status: approved by the owner (2026-12-21); screens decided in `design/live-demo/decision.md`.

## Intent

The docs site's demo (`docs-site/demo.md`, `docs-site/.vitepress/theme/demo/`) is a scripted day at the Cairo East
depot: eight fixed steps on one memory store. It shows the event store, but nobody *uses* anything. The owner wants
what LiveStore's TodoMVC with its devtools gives a visitor, and more: real apps you click through, on several
devices at once, each with its own **offline switch**, a toggle that turns the app into **a view of its event
store**, and on every device **the state of the other clients**.

LiveStore splits this in two: plain TodoMVC examples (`livestorejs/livestore`, `examples/web-todomvc*`) and a
separate, closed-source devtools app (eventlog browser, sync status) opened in another tab. There is no source to
borrow; this demo puts the inspector inside the page.

Success: a visitor opens one page, takes a courier's phone offline, scans packages, sees them pending, reconnects,
watches them reach the dispatcher; sees that assigning a package is refused offline and why; and, with the unsafe
switch on, makes two offline devices break `OneOpenCasePerScan` and sees the break after the merge.

## Goals

- Two apps on the existing company model (`examples/company/src/Company.ts`), run side by side as device panes:
  - **Dispatcher console** (one pane): registers packages, onboards couriers, assigns packages (`AssignPackage`),
    opens and resolves cases (`OpenCase`, `ResolveCase`); a table of packages with assignee, last scan, cases.
  - **Courier phone** (two panes, two couriers): starts a shift, lists their packages, scans (`ScanPackage`), and
    flags a problem with a scan (`OpenCase` about that scan). Flagging is online-only in the safe model and works
    offline in unsafe mode. So a courier and the dispatcher, or two couriers, can each open a case about the same
    scan while offline (decided by the owner after the builder check).
- **Real sync.** Each pane is a device with its own KV store (`@causalog/kv`, `Kv.layer` over an in-memory
  `ListenableKeyValueStore`); one hub in the page (`SyncServer` over a memory store); devices push with the library's
  worker and pull with `Replicator`. Nothing is copied between stores by the demo itself.
- **Per-pane offline switch** that cuts that device's link to the hub, so its push reports `Unreachable` exactly as
  a dropped network would; reconnecting resumes push and pull.
- **Per-pane event view toggle**: the app UI swaps for that device's event graph, pending (unsynced) events drawn
  dashed, synced solid, received ones marked by origin. Reuses `DagGraph.vue` where it fits.
- **Peer strip on every pane**: each other device's online/offline state, its pending count, its last action, and
  the hub's position. Read from the in-page devices (their `SyncStatus`/`SyncQueue`, their worker's `SyncHealth`),
  since they share the page: this is the demo's god's-eye view, labelled as such.
- **Coordination made visible.** Commands that need the hub (`AssignPackage`, `OpenCase`: their rules are declared
  `underMerge: "needsCoordination"`) are disabled on an offline pane, with the reason in the UI. Offline-safe
  commands run and queue.
- **Unsafe switch** (page level): runs the page on `OfflineCases` (`examples/company/src/Checks.ts`), where `OpenCase`
  is decided offline. After each sync the hub's rules are checked; a broken rule is flagged on the hub row and on
  the panes whose events took part, with the two cases named.
- A reset button that rebuilds every store and the hub to the seeded start.

## Non-goals

- A real network (separate tabs, phones, the deployed Worker). That is approach B below, a possible follow-up.
- Authentication, admission policies, quarantine, rewrites: present in the library, not shown.
- Replacing the scripted demo. It stays at `/demo` as the guided introduction; the live demo is a new page,
  `/demo/live` (owner may change this).
- Persistence across reloads.

## Anti-goals

- Fake sync: if what moves events between panes is demo code rather than `@causalog/sync`, the demo has failed
  even if it looks right.
- A demo that only ever shows safety: the unsafe switch must reliably produce a visible broken rule.
- Leaking the runtime into the docs' server render (the scripted demo imports the runtime on mount; so does this).
- A public API change made only for the demo without the owner saying so (see "Left to the builder").

## Constraints

- Runs in a browser tab, no Node (`examples/company/test/browser.test.ts` already proves the model and `Verify` do).
- Repository rules (`AGENTS.md`): code shown in docs is checked; vocabulary per
  `docs/decisions/2026-12-domains-and-vocabulary.md`; no RouteLab domain; changesets for shipped packages if any
  package changes.
- New screens start as mockups (owner's rule): the two apps, the peer strip, the event view and the broken-rule
  state are mocked up and picked before UI code, as the scripted demo was (`design/demo/`).
- Bundle: sync and KV join the docs bundle for this page only (lazy import on mount).

## Approaches

- **A. Real sync, all in one page (chosen).** KV device stores, an in-page `SyncServer` hub, each device linked to
  it through a hub connection the page can cut. Real worker, real `SyncStatus`, real `Replicator`. Costs: the
  in-process hub link exists only as a test helper today (`packages/sync/src/test/hubInProcess.ts`); the docs
  bundle grows.
- **B. Real sync over the network**: each device a tab or a phone, against the company Worker over RPC. Most
  convincing, but the docs site would depend on a deployed hub with per-visitor isolation and reset. Deferred.
- **C. Simulated sync**: memory stores copying events. Cheapest; rejected by the anti-goal above.

The owner picked A, shipping (over warehouse inventory and hotel booking, which would need new models), and the
unsafe switch (over "safe only" and a scripted tour).

## Decided

- Domain: the shipping company, existing model and `OfflineCases`; two apps (dispatcher console, courier phone),
  three panes (one dispatcher, two couriers). Couriers can open a case about a scan, which lets two devices break
  `OneOpenCasePerScan` in unsafe mode. The dispatcher pulls every scan at the depot, and a courier holds their own,
  so the dependable break is a courier and the dispatcher both flagging the same scan while offline. Two couriers
  can break it only if both of them pull that scan, which is left to the builder's choice of streams.
- Real `@causalog/sync` between in-page devices and an in-page hub; per-pane offline switch; per-pane event view;
  peer strip; disabled online-only commands with the reason; page-level unsafe switch.
- New page beside the scripted demo, in the docs site (Vue, as the existing demo).
- Screens (mockups round 1, `design/live-demo/decision.md`): panes side by side; switch and peer footer in each
  pane; an App/Events flip per pane; a banner and marked panes when a rule breaks; and a shared timeline (one lane
  per device and the hub) behind a toolbar switch, off by default, built last.

## Calls made after the builder check (the owner may override)

- **The unsafe switch resets the page into the other model.** `OfflineCases` is another model, with its own registry, so
  flipping the switch rebuilds the hub and every device and seeds them again, as reset does. Nothing is hot-swapped.
- **Online-only commands come from the model, not from names.** Every command declares `offline` (`Command.make`,
  `Command.record`), and the UI disables commands with `offline: false` on a pane that is offline. If the library
  already refuses those commands on its own when the hub can't be reached, the UI shows that refusal and doesn't
  build its own check.
- **In unsafe mode the hub accepts the batch that breaks the rule.** `OfflineCases` declares the rule
  `underMerge: "holds"`, so nothing refuses the second case's events at sync time. The page checks each rule by
  running its query over the hub's store after every accepted batch (no public rule checker was found). A broken
  rule is named on screen, with the events involved and the devices those events came from.
- **Library fixes go in their own PRs.** Any gap in `@causalog/sync` or `@causalog/kv` gets a PR with tests, a
  changeset and its API-report change, landing before the demo PR. The demo PR itself only touches docs and examples.

## Left to the builder

- **The hub link.** Preferred: the public path, `SyncHub.layerRpc(client, { origin })` with an RPC client wired
  in memory to `SyncRpcServer`'s handlers, the offline switch failing calls as a transport error; no API change.
  Fallback: an in-page copy of `hubInProcess.ts`'s adapter wrapped by the switch. Exporting an in-process hub from
  `@causalog/sync` is a public API change: ask the owner first.
- How pull is triggered (on reconnect and on a short interval vs. after every hub change) and the
  `ReplicationStream` each app pulls (dispatcher: the depot's events; courier: their assignments and shifts).
- Where the rules are checked in unsafe mode (on the hub's store after each accepted batch is the natural place)
  and how a broken rule is reported (the rule name and the events involved).
- How the seed data is created (commands, as `Checks.ts`'s `setup` does, run on the dispatcher then synced).
- Gaps in the stores met on the way (the module map lists KV-only sync members): fix in the library with tests,
  or report; do not work around in the demo silently.
- Layout below 1200 px (panes stacked or tabbed) and on phones.
