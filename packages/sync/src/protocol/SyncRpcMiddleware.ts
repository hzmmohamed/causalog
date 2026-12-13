/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Headers } from "effect/http"
import { RpcMiddleware } from "effect/rpc"
import { Context, Effect, Layer, Schema } from "effect"

import { ProtocolVersionErrorSchema, SyncAuthDenied } from "causalog/internal"
import {
	checkProtocolVersion,
	parseProtocolHeader,
	PROTOCOL_VERSION,
	SYNC_PROTOCOL_HEADER,
} from "./SyncProtocol.js"

// ─── CurrentUser ────────────────────────────────────────────────────────────

/** Authenticated user identity extracted from JWT */
export class CurrentUser extends Schema.Class<CurrentUser>("CurrentUser")({
	sub: Schema.String,
	email: Schema.optional(Schema.String),
}) {}

export class CurrentUserTag extends Context.Service<CurrentUserTag, CurrentUser>()(
	"@causalog/CurrentUser"
) {}

// ─── Auth Middleware ────────────────────────────────────────────────────────

export class SyncAuthMiddleware extends RpcMiddleware.Service<
	SyncAuthMiddleware,
	{ provides: CurrentUserTag }
>()("@causalog/SyncAuthMiddleware", {
	error: SyncAuthDenied,
	requiredForClient: true,
}) {}

// ─── Protocol version middleware ────────────────────────────────────────────

/**
 * Refuses every RPC whose `x-causalog-protocol` header names a version outside
 * the hub's window (`docs/spec/sync-protocol.md` §3): a missing or unreadable
 * header is `ProtocolTooOld`, so a device that skipped the handshake cannot
 * slip through. `Handshake` is outside it: it carries the version in its body.
 */
export class SyncProtocolMiddleware extends RpcMiddleware.Service<SyncProtocolMiddleware>()(
	"@causalog/SyncProtocolMiddleware",
	{ error: ProtocolVersionErrorSchema, requiredForClient: true }
) {}

/** The hub half of {@link SyncProtocolMiddleware}; `EventSyncHandlers` provides it. */
export const SyncProtocolCheck = Layer.succeed(SyncProtocolMiddleware, (effect, { headers }) => {
	const refused = checkProtocolVersion(parseProtocolHeader(headers[SYNC_PROTOCOL_HEADER]))
	return refused === undefined ? effect : Effect.fail(refused)
})

/**
 * The device half of {@link SyncProtocolMiddleware}: sends `version` (this
 * code's `PROTOCOL_VERSION` by default) in the header of every RPC that needs it.
 */
export const syncProtocolClient = (version: number = PROTOCOL_VERSION) =>
	RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) =>
		next({ ...request, headers: Headers.set(request.headers, SYNC_PROTOCOL_HEADER, String(version)) })
	)

/** {@link syncProtocolClient} at this code's version. */
export const SyncProtocolClient = syncProtocolClient()
