/**
 * The sync RPCs' middlewares: the protocol version check (both halves) and
 * the authentication middleware the host provides, with the caller it
 * provides (`SyncCaller`).
 *
 * @module
 */
import { Headers } from "effect/http"
import { RpcMiddleware } from "effect/rpc"
import { Context, Effect, Layer } from "effect"

import { ProtocolVersionErrorSchema, SyncAuthDenied } from "causalog/internal"
import {
	checkProtocolVersion,
	parseProtocolHeader,
	PROTOCOL_VERSION,
	SYNC_PROTOCOL_HEADER,
} from "./SyncProtocol.js"

// ─── The caller ─────────────────────────────────────────────────────────────

/**
 * The authenticated caller of a sync RPC, as the host's authentication
 * middleware ({@link SyncAuthMiddleware}) provides it. Its type is the host's:
 * the hub only hands it to the host's own `SyncGatekeeper`, whose
 * `gatekeeper<Caller>` names it (DR-25; I03 replaces it with the
 * authenticated actor).
 */
export class SyncCaller extends Context.Service<SyncCaller, unknown>()("@causalog/SyncCaller") {}

// ─── Auth Middleware ────────────────────────────────────────────────────────

export class SyncAuthMiddleware extends RpcMiddleware.Service<
	SyncAuthMiddleware,
	{ provides: SyncCaller }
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
