/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Rpc, RpcGroup } from "effect/rpc"
import { Schema } from "effect"

import { PersistedStorageError } from "./StoreErrors.js"
import {
	AuthorizationError,
	EventNotFoundInRemoteError,
	FetchByFilterResponseSchema,
	FetchEventResponseSchema,
	HandshakeRequestSchema,
	HandshakeResponseSchema,
	ProtocolVersionErrorSchema,
} from "./SyncPorts.js"
import {
	BatchTooLargeError,
	FetchByFilterRequestSchema,
	FetchEventRequestSchema,
	IsProcessedRequestSchema,
	IsProcessedResponseSchema,
	SubmitBatchRequestSchema,
	SubmitBatchResponseSchema,
} from "./SyncProtocol.js"
import { SyncAuthMiddleware, SyncProtocolMiddleware } from "./SyncRpcMiddleware.js"

/**
 * The RPC wire-protocol marker, carried as a request header in the RPC
 * envelope's `headers` tuples (not merely an HTTP header — the server's
 * `RpcSerialization` reads the decoded request body, so the header must ride
 * inside the framed message).
 *
 * A server that also answers Effect 3 clients may send them a v3-shaped
 * cause tree by default; a v4 client sends this marker to opt into the plain
 * v4 failure envelope (an array of reasons). Shared here so client and server
 * use one definition.
 */
export const RPC_PROTOCOL_HEADER = "x-routelab-rpc"

/** Value a v4 (Effect 4) client sends for {@link RPC_PROTOCOL_HEADER}. */
export const RPC_PROTOCOL_EFFECT4 = "effect4"

/**
 * The sync RPCs (`docs/spec/sync-protocol.md`). Every RPC but `Handshake`
 * carries the protocol version in the `x-causalog-protocol` header and is
 * refused outside the hub's window; `Handshake` carries it in its body. All of
 * them are behind the authentication middleware.
 *
 * Every payload and answer is a schema of `SyncProtocol.ts` or `SyncPorts.ts`,
 * declared once there. An RPC's `error` lists only its own errors: the
 * middlewares' (`SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`) reach the
 * client through the middleware declarations, and a handler may fail with them
 * directly (Effect 4.1.3), as `IsProcessed` does. `Handshake` is outside the
 * version middleware, so the version refusals are its own errors.
 */
export class EventSyncRpcs extends RpcGroup.make(
	Rpc.make("SubmitBatch", {
		payload: SubmitBatchRequestSchema,
		success: SubmitBatchResponseSchema,
		error: Schema.Union([AuthorizationError, BatchTooLargeError]),
	}),

	Rpc.make("FetchEvent", {
		payload: FetchEventRequestSchema,
		success: FetchEventResponseSchema,
		error: Schema.Union([EventNotFoundInRemoteError, PersistedStorageError]),
	}),

	Rpc.make("FetchByFilter", {
		payload: FetchByFilterRequestSchema,
		success: FetchByFilterResponseSchema,
		error: PersistedStorageError,
	}),

	/**
	 * Version 1 only (`docs/spec/sync-protocol.md` §13): removed in version 2,
	 * answered to a version 1 device while version 1 is in the window.
	 */
	Rpc.make("IsProcessed", {
		payload: IsProcessedRequestSchema,
		success: IsProcessedResponseSchema,
	})
)
	.middleware(SyncProtocolMiddleware)
	.add(
		Rpc.make("Handshake", {
			payload: HandshakeRequestSchema,
			success: HandshakeResponseSchema,
			error: ProtocolVersionErrorSchema,
		})
	)
	.middleware(SyncAuthMiddleware) {}
