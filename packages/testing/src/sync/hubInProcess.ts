/**
 * The `Hub` port over a hub's `SyncServer` in the same process, for
 * `SyncReplicas`: no sockets, no RPC (as `SyncLaws`' own).
 *
 * @internal
 * @module
 */
import { Actor } from "causalog"
import { EventIdSchema } from "causalog/store/authoring"
import { SyncProtocol } from "@causalog/sync"
import { SyncRpcServer } from "@causalog/sync/hub"
import { DateTime, Effect } from "effect"

import { Hub } from "../internal/coreSource.js"

import type { SyncServer } from "@causalog/sync/hub"

/** The hub port's operations. */
export type HubPort = Parameters<typeof Hub.of>[0]

/** A device's caller, as the hub's authentication would give it: a test actor whose account is `origin`. */
export const callerOf = (origin: string) => ({
	actor: Actor.test(undefined, { principals: { account: origin } }) as Actor.Value,
})

/** The `Hub` port over a `SyncServer` in the same process; the device's batches are `origin`'s, judged for `caller`. */
export const inProcess = (
	server: SyncServer.SyncServerService,
	origin: string,
	caller: ReturnType<typeof callerOf>
): HubPort =>
	Hub.of({
		handshake: ({ protocolVersion, registry, origin: presenting }) =>
			Effect.gen(function* () {
				const refused = SyncProtocol.checkProtocolVersion(protocolVersion)
				if (refused !== undefined) return yield* refused
				// As the RPC hub does: the presented registry is kept, never failing the handshake.
				if (registry !== undefined) yield* server.present(presenting ?? origin, registry).pipe(Effect.ignore)
				const { storeInstance, backupSafe } = yield* server.watermark().pipe(Effect.orDie)
				return {
					protocolVersion,
					minimumVersion: SyncProtocol.MINIMUM_PROTOCOL_VERSION,
					hubInstance: storeInstance,
					serverTime: yield* DateTime.now,
					...(protocolVersion >= SyncProtocol.ALIASES_PROTOCOL_VERSION
						? { aliasVersion: yield* server.aliasVersion.pipe(Effect.orDie) }
						: {}),
					backupSafe,
					// As the RPC hub answers version 9: the chain budgets devices split by (#350).
					...(protocolVersion >= SyncProtocol.BUDGETS_PROTOCOL_VERSION ? { budgets: server.chainBudgets } : {}),
				}
			}),
		// As the RPC hub answers version 5: the results, then the hub store's instance and watermark.
		submit: (chains) =>
			Effect.gen(function* () {
				const outcomes = yield* server.processBatch({ chains: [...chains], origin }, caller)
				const { storeInstance, backupSafe } = yield* server.watermark().pipe(Effect.orDie)
				return { results: outcomes.map(SyncRpcServer.chainResult), watermark: { hubInstance: storeInstance, backupSafe } }
			}),
		fetchEvent: (eventId) => server.fetchEvent({ eventId: EventIdSchema.make(eventId) }, caller),
		fetchByFilter: (seeds, limit, cursor) =>
			server.fetchByFilter({ filters: seeds, limit, ...(cursor === undefined ? {} : { cursor }) }, caller),
		fetchAliases: (after) => server.fetchAliases({ after }, caller),
	})
