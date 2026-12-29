/**
 * What a store offers beyond the core contract, as named capabilities.
 * Contexts are core on every store (contract rule 2), so they
 * are not a capability; neither is a frontier.
 *
 * Every flag comes from the store's layer type ({@link CapabilitiesOf}): a
 * store cannot declare a capability or sync port its layer does not provide,
 * nor leave out one it does.
 *
 * A case that needs a capability is skipped, visibly, on a store that does not
 * have it.
 */
import type { Prunable, Sequenced } from "causalog/store"
import type { SyncInbox, SyncQueue, SyncStatus } from "../internal/coreSource.js"

/**
 * The capability and sync-port services a store layer may provide.
 *
 * @since 0.1.0
 * @experimental
 */
export type Capability = Sequenced | Prunable | SyncQueue | SyncInbox | SyncStatus

/**
 * @since 0.1.0
 * @experimental
 */
export interface Capabilities {
	/** {@link Sequenced}: sequence numbers and the head. */
	readonly sequenced: boolean
	/** {@link Prunable}: `deleteEvents`. */
	readonly prunable: boolean
	/** {@link SyncQueue}: `getPendingChains`, `recordSyncOutcome`. */
	readonly syncQueue: boolean
	/** {@link SyncInbox}: `replicateFromRemote`, `insertReplicatedEvent`, `insertReplicatedEvents`. */
	readonly syncInbox: boolean
	/** {@link SyncStatus}: `syncProgress`. */
	readonly syncStatus: boolean
}

/**
 * The capabilities of a store whose layer provides `Caps`: every flag is fixed by the type.
 *
 * @since 0.1.0
 * @experimental
 */
export type CapabilitiesOf<Caps> = Capabilities & {
	readonly sequenced: [Sequenced] extends [Caps] ? true : false
	readonly prunable: [Prunable] extends [Caps] ? true : false
	readonly syncQueue: [SyncQueue] extends [Caps] ? true : false
	readonly syncInbox: [SyncInbox] extends [Caps] ? true : false
	readonly syncStatus: [SyncStatus] extends [Caps] ? true : false
}

/**
 * Every capability and sync port: the flags of a store whose layer provides all of {@link Capability}
 * (in 0.1, memory, SQLite, and Postgres through `Postgres.layerQueue`).
 *
 * @since 0.1.0
 * @experimental
 */
export const everyCapability: CapabilitiesOf<Capability> = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
	syncStatus: true,
}

/**
 * No capability and no sync port: the flags of a store whose layer provides only the core contract.
 *
 * @since 0.1.0
 * @experimental
 */
export const noCapability: CapabilitiesOf<never> = {
	sequenced: false,
	prunable: false,
	syncQueue: false,
	syncInbox: false,
	syncStatus: false,
}
