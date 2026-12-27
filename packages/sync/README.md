# @causalog/sync

Sync for [causalog](../causalog#readme): devices push the events they wrote to a hub and pull the hub's
events back, over the sync protocol of `docs/spec/sync-protocol.md` (version 8; a hub accepts the current version and the one before) on Effect RPC.

```sh
npm install causalog @causalog/sync effect
```

Three entry points, each a set of namespaces:

| Entry | What it holds |
|---|---|
| `@causalog/sync` | The protocol: `SyncProtocol` (versions, request and response schemas, byte limits), `SyncRpc` (the RPC group `EventSyncRpcs`), `SyncRpcMiddleware` (the version and authentication middlewares: `layerAuthentication()` and `layerProtocol` on the hub, `layerBearerClient(token)` and `layerProtocolClient()` on a device; `SyncCaller`), `WireChain` (a chain on the wire), and `HubClient`, the `Hub` client a device talks to its hub through. It re-exports the sync ports and the errors a hub answers with from `causalog/sync-ports` (`Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`, `SyncWatermark`, `DeviceLedger`, `QuarantineStore`, `SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`, `HubUnreachable`, …) |
| `@causalog/sync/hub` | The hub: `Sync.layerHub({ admit, receive, backupSafe })` (the hub configured in one place, judging each device by the application's functions: `Admission.make(registry, { relations, standing })`, as of the device's last acknowledged position, and what a device may `receive`; `Receive.where((actor, node, via) => …)` or `Receive.everything`; `backupSafe` declares the hub's backup-safe watermark, below which devices may delete synced events: `BackupSafe.behind({ events })` or `BackupSafe.atHead`, T51), `Sync.layerHubTrusted({ backupSafe })` (a hub that judges no caller: it admits by structure and serves every event), `SyncServer` (admits pushed chains into the hub's store, answers fetches; the actor is the one the authentication middleware provides) and `SyncRpcServer` (the RPC handlers, `SyncRpcServer.layer`) |
| `@causalog/sync/device` | The device: `Sync.layerDevice(registry, { origin, hub, push, pull, state })` assembles it in one call, a layer over the device's store (`hub`: `Sync.http(url, { bearer })` over the `HttpClient` in context, or `Sync.rpc(makeClient, { bearer })`; `state`: `Sync.layerStateInMemory` or `Sync.layerStateInBacking(kv)`), `Sync.drain({ within })` pushes, then pulls, within its window, and `Sync.health` reports the link (`Option<DateTime.Utc>` times). The parts: `PushWorker` (`pushOnce`, `drainPending`, `handshake`, which records the hub's backup-safe watermark and re-offers after a restore, and the background worker `PushWorker.layer`), `PushScheduler`, `Replicator` (it requires a `StreamStateStore`: `StreamState.layerMemory` or `StreamState.layerKv(kv)`), `ReplicationStream` (a selection: `make(name, (params) => filter)`, a kit filter) and `StreamState` |

The ports a store implements for sync (`Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`) are the core's
(`causalog/sync-ports`): every store layer provides them, and this package uses and re-exports them. A `SubmitBatch` span carries its attributes under
`causalog.sync` unless the host provides another prefix (`SyncRpcServer.SyncSpanPrefix`).

## Authentication

The hub authenticates every RPC through the core's `Authentication` port (I03): the host provides a provider
(`Authentication.layer(provider)`, built from values) and the middleware `layerAuthentication()`, which reads the
request's credential (a bearer token unless `credential` says otherwise), provides the caller as
`Authenticated` (`SyncCaller`) and as the library's `Actor` (`actor`; `Authentication.toActor` unless given), and
hands the actor to the host's own functions (`Sync.layerHub`'s `admit` and `receive`, SEC04). A missing or refused credential is `SyncAuthDenied`; a provider that
could not be reached is `AuthenticationUnavailable`, which a device reads as no answer (`HubUnreachable`).

```ts example
import { Effect, Layer, Schema as S } from "effect"
import { Authentication, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { SyncRpcMiddleware } from "@causalog/sync"
import { Admission, BackupSafe, Quarantine, Receive, Sync } from "@causalog/sync/hub"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
	},
	// The rejection event a hub command appends for a quarantined event.
	Quarantine: Quarantine.events,
})

/** The application's own view of a caller: `actor.app` in admission and `receive`. */
type Courier = { readonly userId: string }

/** A test provider; in production, `Oidc` from `@causalog/auth-oidc` or the host's own. */
const provider = Authentication.test({ "phone-token": { subject: "courier-17" } })

export const hub = Sync.layerHub<Courier>({
	// An open hub, for a test: it admits every device's events and sends every event to every device. A real hub
	// decides per actor: `standing: (actor, asOf) => …` answers what the actor could read as of its last
	// acknowledged sync (an `Admission.standing((node) => …)`), and `receive: Receive.where((actor, node) => …)`
	// answers, per event about to be served, whether this actor may see it.
	admit: Admission.make(registry, { standing: () => Effect.succeed(Admission.everything) }), // admits everything
	receive: Receive.everything, // sends everything
	backupSafe: BackupSafe.behind({ events: 10_000 }), // required: devices delete synced events only below it
}).pipe(
	Layer.provideMerge(Memory.layer(registry)),
	Layer.provideMerge(
		SyncRpcMiddleware.layerAuthentication({
			actor: (caller) => Authentication.toActor(caller, { app: (caller) => ({ userId: caller.subject.id }) }),
		}).pipe(Layer.provide(Authentication.layer(provider)))
	)
)
```

A device is one call, over its store:

```ts example
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Memory } from "causalog/memory"
import { Sync } from "@causalog/sync/device"
import type { SealedEventRegistry } from "causalog/store"

declare const registry: SealedEventRegistry
declare const token: string

const device = Sync.layerDevice(registry, {
	origin: "courier-phone-17",
	hub: Sync.http("https://events.example.com/rpc", { bearer: token }),
	push: { selectors: [], holdBack: "2 hours" }, // events younger than 2 hours leave only through a selector
	pull: [],
	state: Sync.layerStateInMemory,
}).pipe(Layer.provideMerge(Memory.layer(registry)), Layer.provide(FetchHttpClient.layer))

/** Pushes what the device holds, then pulls its selections, within 25 seconds. */
export const syncNow = Sync.drain({ within: "25 seconds" }).pipe(Effect.provide(device))
```

A device and a hub together, over RPC in one process, are on the guide's
[sync page](https://hzmmohamed.github.io/causalog/guide/sync).

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

### Migrating from `CurrentUser`

Before I03 the host wrote its own middleware that provided `SyncCaller` as its own caller type (RouteLab's
`CurrentUser { sub, email }`), and its gatekeeper took that type (`gatekeeper<Caller>`). Now (with SEC04, the gatekeeper is gone: see `Sync.layerHub`):

- **The middleware.** Replace the host's `Layer.succeed(SyncAuthMiddleware, …)` with `layerAuthentication()` and a
  provider behind the `Authentication` port. Token verification moves into the provider's `authenticate`
  (`Authentication.make`); it fails with `Unauthenticated` for a bad token and `AuthenticationUnavailable` when the
  key set cannot be fetched (never the other way round). A host that keeps its own middleware must now provide
  both `SyncCaller` (an `Authentication.Authenticated`) and the `Actor`.
- **`SyncCaller`** is the provider's `Authenticated`: `sub` is `subject.id` (with `subject.issuer`); claims such as a
  verified email are in `claims`, typed by the provider.
- **The hub's functions.** `admit`'s standing and relations and `receive` take the caller's `Actor`: the account
  is `actor.principals.account` (the subject's id unless `actor` maps it), how it signed in is
  `actor.authentication`, and the application's own attributes are `actor.app` (`Sync.layerHub<App>`).
- **Devices.** `Sync.layerDevice`'s hub (`Sync.http(url, { bearer })`, `Sync.rpc(makeClient, { bearer })`) sends the
  bearer token itself; a device assembled from the parts sends the credentials with `layerBearerClient(token)` (or
  `layerCredentialsClient(headers)`) as the client half of `SyncAuthMiddleware`. A device handles `SyncAuthDenied` as before (sign in again); the new
  `AuthenticationUnavailable` arrives as `HubUnreachable` (wait), as any other answer it does not know.
- **Telemetry.** The span's `enduser.id` is the actor's account, no longer the caller's `sub`.

The entries' API is in `api/causalog-sync.api.md`. Peers: `causalog` and `effect` at `^4.2.1`.

MIT — see [LICENSE](./LICENSE).
