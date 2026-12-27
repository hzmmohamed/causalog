/**
 * Compile-time check against the built `dist` through the package's own `exports` (T43, DR-15): no
 * published entry point of the core exports the sync client or hub, the replicator, the push scheduler
 * (all in @causalog/sync since T44b), leases, the relational or in-memory projectors, or the display aliases. Each forbidden import must fail to
 * compile (`@ts-expect-error`); the plain imports above them prove every entry resolves, so a missing
 * `dist` fails here rather than satisfying the expectations. Run by `scripts/dist-smoke.ts` after
 * `pnpm build`. The `./sync-ports` entry exports the sync ports (`Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`, …)
 * and their errors as values, which the stores implement and `@causalog/sync` re-exports (#368); the `./internal`
 * entry (the kit of the store packages, the testing package and @causalog/sync) no longer does, and no entry
 * exports the sync client, the hub or the protocol. The `./postgres` and `./sqlite`
 * entries are gone: the stores are the packages @causalog/postgres and @causalog/sqlite. The `.add` chain is
 * gone from every entry: `Registry.define` is the only way to write a registry (DR-65). The `./store/authoring`
 * entry holds what only a store or sync author calls (ST-5, #435); `causalog/store` no longer exports it.
 * The root's `Filter`, `Requirement`, `Rule` and `Command` name types only: their values come from the kit
 * (`Model.kit(registry)`), and a value use fails to compile against the published declarations too.
 */
import { Actor, AppendConflicted, Deployment, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { hashDdl } from "causalog/internal"
import { DraftEventChain, ErrorCatalogue, Footprint, QueryRegistry, describeQuery } from "causalog/store"
import { Hub, HubUnreachable, ProtocolTooOld, SyncAuthDenied, SyncQueue } from "causalog/sync-ports"
import type { Store } from "causalog/store"
import { AliasTable, hashEvent, readerOf, withAncestors } from "causalog/store/authoring"
import type { AncestorNode, EncodedEventNode } from "causalog/store/authoring"
import type { HandshakeRequest } from "causalog/sync-ports"
import * as Root from "causalog"
import type { Command, Filter, Requirement, Rule } from "causalog"

export const resolved = [Registry.fingerprint, AppendConflicted, Memory.layer, hashDdl, DraftEventChain.make]

// The store author's kit (ST-5, #435).
export const authoring = [AliasTable, hashEvent, readerOf, withAncestors]
export type AuthoringTypes = [EncodedEventNode, AncestorNode<never, never>]

// The sync ports' entry publishes its service keys and errors as values (a class is a value and a type), and a
// surface's helpers in `causalog/store` are values too.
export const syncPorts = [Hub, SyncQueue, SyncAuthDenied, ProtocolTooOld, HubUnreachable]
export const denied: SyncAuthDenied = new SyncAuthDenied()
const surface = [ErrorCatalogue, Footprint.of, QueryRegistry.make, describeQuery]
export const surfaceValues: number = surface.length
export type Signatures = [HandshakeRequest, Store.Device]

// A schema a namespace re-exports is a value and a type, as at run time: `Actor.Digest` is what an event holds in
// place of a secret (the declaration bundler wrote these as types only; `tsup.config.ts` restores the values).
export const schemas = [
	Actor.Digest,
	Actor.Strength,
	Actor.Principals,
	Actor.Method,
	Actor.AuthenticationContext,
	Deployment.Manifest,
	Deployment.QueryManifest,
	Deployment.StoreManifest,
]
export type Held = { readonly digest: Actor.Digest; readonly strength: Actor.Strength; readonly manifest: Deployment.Manifest }

// The root names the definitions' types; each value comes from the kit, so none is a value of the root.
export type RootTypes = [Rule.AnyRule, Requirement.AnyBound, Command.InputFields, Filter.TagFilter<never, never>]
// @ts-expect-error -- the root's Rule is a type: a rule is made with the kit's Rule
const _Rule_value = Root.Rule.always
// @ts-expect-error -- the root's Filter is a type: a filter is made with the kit's Filter
const _Filter_value = Root.Filter.tag
// @ts-expect-error -- the root's Requirement is a type: a requirement is made with the kit's Requirement
const _Requirement_value = Root.Requirement.make
// @ts-expect-error -- the root's Command is a type: a command is made with the kit's Command
const _Command_value = Root.Command.make

// @ts-expect-error -- the store contract is causalog/store, not the root (DR-71, AE10)
import { DraftEventChain as _DraftEventChain_root } from "causalog"
// @ts-expect-error -- the store contract is causalog/store, not the root (DR-71, AE10)
import { EventStoreReader as _EventStoreReader_root } from "causalog"
// @ts-expect-error -- one home per name: EventStore is the root's (AE10)
import { EventStore as _EventStore_store } from "causalog/store"
// @ts-expect-error -- the store author's kit is causalog/store/authoring, not causalog/store (ST-5, #435)
import { hashEvent as _hashEvent_store } from "causalog/store"
// @ts-expect-error -- the store author's kit is causalog/store/authoring, not causalog/store (ST-5, #435)
import { readerOf as _readerOf_store } from "causalog/store"
// @ts-expect-error -- the store author's kit is causalog/store/authoring, not causalog/store (ST-5, #435)
import type { EncodedEventNode as _EncodedEventNode_store } from "causalog/store"
// @ts-expect-error -- renamed AncestorNode, in causalog/store/authoring (G7c-2, #435)
import type { GhostNode as _GhostNode_store } from "causalog/store"
// @ts-expect-error -- no longer exported (G7c-2, #435)
import { liveEventNodeSchema as _liveEventNodeSchema_store } from "causalog/store"
// @ts-expect-error -- no longer exported (G7c-2, #435)
import { ghostTagOf as _ghostTagOf_authoring } from "causalog/store/authoring"
// @ts-expect-error -- one home per name: the reader service is causalog/store's (#435)
import { EventStoreReader as _EventStoreReader_authoring } from "causalog/store/authoring"
// @ts-expect-error -- no authorization policy is enforced yet, so the root does not claim Access (AU-7, A05)
import { Access as _Access_root } from "causalog"

// @ts-expect-error -- entry removed: the Postgres store is @causalog/postgres (T44a)
import { Postgres as _Postgres } from "causalog/postgres"
// @ts-expect-error -- entry removed: the SQLite store is @causalog/sqlite (T44a)
import { Sqlite as _Sqlite } from "causalog/sqlite"

// @ts-expect-error -- not exported: a registry is written with Registry.define (DR-65)
import { EventRegistry as _EventRegistry_root } from "causalog"
// @ts-expect-error -- not exported: a registry is written with Registry.define (DR-65)
import { EventRegistry as _EventRegistry_memory } from "causalog/memory"
// @ts-expect-error -- not exported: a registry is written with Registry.define (DR-65)
import { EventRegistry as _EventRegistry_internal } from "causalog/internal"

// @ts-expect-error -- not exported (DR-15)
import { SyncQueue as _SyncQueue_root } from "causalog"
// @ts-expect-error -- the sync ports are causalog/sync-ports, no longer the store kit's (#368)
import { Hub as _Hub_internal } from "causalog/internal"
// @ts-expect-error -- the sync ports' errors are causalog/sync-ports' (#368)
import { SyncAuthDenied as _SyncAuthDenied_internal } from "causalog/internal"
// @ts-expect-error -- the surface's helpers are causalog/store's (#368)
import { Footprint as _Footprint_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { SyncInbox as _SyncInbox_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { SyncStatus as _SyncStatus_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { SyncServer as _SyncServer_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { SyncWorker as _SyncWorker_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { EventSyncHandlers as _EventSyncHandlers_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { defineReplicationStream as _defineReplicationStream_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { StreamStateStore as _StreamStateStore_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { EventChainSchema as _EventChainSchema_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { LeaseSession as _LeaseSession_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { withProjectorLease as _withProjectorLease_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { runGatedSetup as _runGatedSetup_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_root } from "causalog"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_root } from "causalog"

// @ts-expect-error -- not exported (DR-15)
import { SyncQueue as _SyncQueue_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { SyncInbox as _SyncInbox_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_memory } from "causalog/memory"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_memory } from "causalog/memory"

// @ts-expect-error -- not exported (DR-15)
import { SyncServer as _SyncServer_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_internal } from "causalog/internal"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_internal } from "causalog/internal"
