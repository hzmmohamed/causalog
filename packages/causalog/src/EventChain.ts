/**
 * The chain a store's sync queue hands out (`SyncQueue.getPendingChains`): the
 * events a device wrote together, resolved and in topological order, as the
 * sync protocol sends them. Types only: the wire schema is `WireChain` in
 * `@causalog/sync`, which checks at compile time that it decodes to
 * exactly these shapes.
 *
 * @internal
 * @module
 */
import type { DateTime } from "effect"

import type { EventId } from "./EventHash.js"

/**
 * One event of a chain: exactly the fields its id hashes over, plus the payload
 * revision it was encoded with (outside the id's preimage; absent for events
 * stored before it was recorded).
 *
 * @since 0.1.0
 * @experimental
 */
export interface PersistedEvent {
	readonly id: EventId
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: { readonly [key: string]: EventId }
	readonly occurredAt: DateTime.Utc
	readonly rev?: number | undefined
}

/**
 * An ordered sequence of events forming a causal subgraph: parents before
 * children, every internal backlink pointing at an earlier event. `chainId` is
 * made by the device and names the chain's result.
 *
 * @since 0.1.0
 * @experimental
 */
export interface EventChain {
	readonly chainId: string
	readonly events: ReadonlyArray<PersistedEvent>
	readonly createdAt: DateTime.Utc
	readonly origin: string
}
