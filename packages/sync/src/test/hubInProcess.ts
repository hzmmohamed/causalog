/**
 * The {@link Hub} port in process, for tests: backed by a {@link SyncServer} in
 * the same process, with no sockets and no RPC. Replaces the former
 * `RemoteSourceFromSyncServer` (PR128).
 *
 * `SyncServerService` already exposes the operations, so this is an adapter
 * rather than an implementation: two in-memory stores replicating with no
 * server between them, which is what makes the closure property testable as a
 * property.
 */
import { DateTime, Effect, Layer } from "effect"

import { EventIdSchema } from "../../../causalog/src/EventHash.js"
import {
	ALIASES_PROTOCOL_VERSION,
	BUDGETS_PROTOCOL_VERSION,
	checkProtocolVersion,
	MINIMUM_PROTOCOL_VERSION,
} from "../protocol/SyncProtocol.js"
import { Hub } from "../../../causalog/src/SyncPorts.js"
import { chainResult } from "../hub/SyncRpcServer.js"
import { SyncServer } from "../hub/SyncServer.js"

import type { HubService } from "../../../causalog/src/SyncPorts.js"
import type { Caller } from "../hub/SyncServer.js"

/**
 * A hub in process over the `SyncServer` in context; `origin` names the
 * device's batches, `caller` the actor they are judged for (none by default).
 */
export const inProcess = (origin = "device-1", caller?: Caller): Layer.Layer<Hub, never, SyncServer> =>
	Layer.effect(
		Hub,
		Effect.gen(function* () {
			const server = yield* SyncServer
			return {
				handshake: ({ protocolVersion, registry, origin: presenting }) =>
					Effect.gen(function* () {
						const refused = checkProtocolVersion(protocolVersion)
						if (refused !== undefined) return yield* refused
						// As the RPC hub does: the presented registry is kept, never failing the handshake.
						yield* server.present(presenting ?? origin, registry).pipe(Effect.ignore)
						const { storeInstance, backupSafe } = yield* server.watermark().pipe(Effect.orDie)
						return {
							protocolVersion,
							minimumVersion: MINIMUM_PROTOCOL_VERSION,
							hubInstance: storeInstance,
							serverTime: yield* DateTime.now,
							...(protocolVersion >= ALIASES_PROTOCOL_VERSION
								? { aliasVersion: yield* server.aliasVersion.pipe(Effect.orDie) }
								: {}),
							backupSafe,
							// As the RPC hub answers version 9: the chain budgets devices split by (#350).
							...(protocolVersion >= BUDGETS_PROTOCOL_VERSION ? { budgets: server.chainBudgets } : {}),
						}
					}),
				// As the RPC hub answers version 5: the results, then the hub store's instance and watermark.
				submit: (chains) =>
					Effect.gen(function* () {
						const outcomes = yield* server.processBatch({ chains: [...chains], origin }, caller)
						const { storeInstance, backupSafe } = yield* server.watermark().pipe(Effect.orDie)
						return {
							results: outcomes.map(chainResult),
							watermark: { hubInstance: storeInstance, backupSafe },
						}
					}),
				fetchEvent: (eventId) => server.fetchEvent({ eventId: EventIdSchema.make(eventId) }),
				fetchByFilter: (seeds, limit, cursor) =>
					server.fetchByFilter({ filters: seeds, limit, ...(cursor === undefined ? {} : { cursor }) }),
				fetchAliases: (after) => server.fetchAliases({ after }),
			} satisfies HubService
		})
	)

/** A hub whose every call dies, with `overrides` in place: for tests that use one or two calls. */
export const stubHub = (overrides: Partial<HubService>): Layer.Layer<Hub> =>
	Layer.succeed(Hub, {
		handshake: () => Effect.die("unused"),
		submit: () => Effect.die("unused"),
		fetchEvent: () => Effect.die("unused"),
		fetchByFilter: () => Effect.die("unused"),
		fetchAliases: () => Effect.die("unused"),
		...overrides,
	})
