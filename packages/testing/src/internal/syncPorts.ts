/**
 * The sync ports the suite and the laws use: the core's own service keys, from the public `causalog/sync-ports`
 * entry, so a key is the very slot a store layer fills, and the core's not-found error, from the root. `src/test/syncPorts.test.ts`
 * checks each against the core's.
 */
import { Effect } from "effect"
import { Hub } from "causalog/sync-ports"

export { EventNotFound } from "causalog"
export { Hub, SyncInbox, SyncQueue, SyncStatus, SyncWatermark } from "causalog/sync-ports"

/** A hub that serves only `fetchEvent`: what the replication contracts need of it. */
export const hubFetching = (fetchEvent: Hub["Service"]["fetchEvent"]): Hub["Service"] =>
	Hub.of({
		handshake: () => Effect.die("the replication contracts only fetch"),
		submit: () => Effect.die("the replication contracts only fetch"),
		fetchByFilter: () => Effect.die("the replication contracts only fetch"),
		fetchAliases: () => Effect.die("the replication contracts only fetch"),
		fetchEvent,
	})
