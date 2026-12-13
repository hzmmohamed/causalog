/**
 * The {@link Hub} port over the sync RPCs (`EventSyncRpcs`): what a device
 * uses to talk to its hub across the network.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Effect, Layer } from "effect"

import { submitWithinBytes } from "./SyncClient.js"
import { isSubmitBatchResponseV2, SYNC_MAX_BATCH_BYTES } from "./SyncProtocol.js"
import { Hub, HubUnreachable } from "./SyncPorts.js"

import type { RpcClient, RpcClientError } from "effect/rpc"

import type { EventSyncRpcs } from "./SyncRpc.js"
import type { HubService } from "./SyncPorts.js"

/** The typed errors a hub answers a call with; anything else is {@link HubUnreachable}. */
const HUB_ERRORS = new Set([
	"ProtocolTooOld",
	"ProtocolTooNew",
	"SyncAuthDenied",
	"EventNotFoundInRemoteError",
	"PersistedStorageError",
	"BatchTooLargeError",
	"AuthorizationError",
])

/**
 * Keeps the hub's typed errors and turns everything else the client fails with
 * (a transport failure, an answer that did not decode) into {@link HubUnreachable}.
 */
const classify = <E>(error: E): Exclude<E, RpcClientError.RpcClientError> | HubUnreachable =>
	typeof error === "object" && error !== null && "_tag" in error && HUB_ERRORS.has(String(error._tag))
		? (error as Exclude<E, RpcClientError.RpcClientError>)
		: new HubUnreachable({ message: String(error), cause: error })

/** What {@link rpc} needs besides the client. */
export interface RpcHubOptions {
	/** The device id every `SubmitBatch` names. */
	readonly deviceId: string
	/** The largest batch to send, in bytes of its chains' JSON encoding; `SYNC_MAX_BATCH_BYTES` by default. */
	readonly maxBytes?: number
}

/**
 * The hub behind an RPC client of `EventSyncRpcs`. The client carries the
 * protocol version header and the credentials (its middlewares, the host's).
 *
 * `submit` sends the chains in batches within `maxBytes`
 * ({@link submitWithinBytes}), halving a batch the hub refuses as too large; an
 * answer in version 1's shape is not one this device asked for, so it counts
 * as no answer.
 */
export const rpc = (
	client: RpcClient.FromGroup<typeof EventSyncRpcs, RpcClientError.RpcClientError>,
	options: RpcHubOptions
): HubService => ({
	handshake: (request) => client.Handshake(request).pipe(Effect.mapError(classify)),

	submit: (chains) =>
		submitWithinBytes({
			chains,
			maxBytes: options.maxBytes ?? SYNC_MAX_BATCH_BYTES,
			send: (batch) =>
				client.SubmitBatch({ chains: batch, deviceId: options.deviceId }).pipe(
					Effect.mapError(classify),
					Effect.flatMap((response) =>
						isSubmitBatchResponseV2(response)
							? Effect.succeed(response.results)
							: Effect.fail(new HubUnreachable({ message: "the hub answered in version 1's shape" }))
					)
				),
		}),

	fetchEvent: (eventId) =>
		// The id is checked when the client encodes the request.
		client.FetchEvent({ eventId: eventId as never }).pipe(Effect.mapError(classify)),

	fetchByFilter: (seeds, limit, cursor) =>
		client
			// A seed's ids are plain strings in code and event ids on the wire:
			// the same JSON, checked when the client encodes the request.
			.FetchByFilter({ filters: seeds as never, limit, ...(cursor === undefined ? {} : { cursor }) })
			.pipe(Effect.mapError(classify)),
})

/** {@link rpc} as a layer. */
export const layerRpc = (
	client: RpcClient.FromGroup<typeof EventSyncRpcs, RpcClientError.RpcClientError>,
	options: RpcHubOptions
): Layer.Layer<Hub> => Layer.succeed(Hub, rpc(client, options))
