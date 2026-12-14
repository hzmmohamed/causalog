/**
 * Wires EventSyncRpcs handlers to SyncServer business logic.
 * Provide this layer to an RpcServer to serve the sync protocol.
 *
 * @module
 */
import { Context, DateTime, Effect, Layer, Result, Option } from "effect"

import { Actor } from "causalog"
import { EventIdSchema } from "causalog/store"
import {
	BatchTooLargeError,
	checkProtocolVersion,
	encodedBatchBytes,
	isRetryable,
	ALIASES_PROTOCOL_VERSION,
	AUTHORSHIP_PROTOCOL_VERSION,
	WATERMARK_PROTOCOL_VERSION,
	MINIMUM_PROTOCOL_VERSION,
	parseProtocolHeader,
	PROTOCOL_VERSION,
	SYNC_MAX_BATCH_BYTES,
	SYNC_PROTOCOL_HEADER,
} from "../protocol/SyncProtocol.js"
import { ProtocolTooNew, SyncPersistenceError } from "causalog/internal"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { SyncProtocolCheck } from "../protocol/SyncRpcMiddleware.js"
import { SyncServer } from "./SyncServer.js"

import type { ChainError, ChainResult } from "causalog/internal"
import type { Caller, ChainOutcome } from "./SyncServer.js"
import type { Position } from "causalog/store"

/**
 * The largest SubmitBatch this server accepts, in bytes of its chains' JSON
 * encoding; a larger one fails whole with `BatchTooLargeError` before anything
 * is authorized or persisted. Defaults to `SYNC_MAX_BATCH_BYTES` (4 MiB); the
 * host may provide another.
 */
export const SyncMaxBatchBytes = Context.Reference<number>("causalog/SyncMaxBatchBytes", {
	defaultValue: () => SYNC_MAX_BATCH_BYTES,
})

/**
 * The prefix of the attributes the hub puts on a `SubmitBatch` span
 * (`<prefix>.chains`, `.events`, `.bytes`, `.outcome`, `.acked`, `.failed`,
 * `.protocol`): `causalog.sync` by default (DR-25); the host may provide another.
 */
export const SyncSpanPrefix = Context.Reference<string>("causalog/SyncSpanPrefix", {
	defaultValue: () => "causalog.sync",
})

/**
 * This hub instance's id, as `Handshake` and (version 4) `SubmitBatch` answer
 * it: by default (`undefined`) the hub store's instance id, which a restore
 * from a backup changes, so devices see a restore as a new instance and offer
 * again what the hub may have lost (T51). A host may provide its own; it must
 * then change it whenever the store is restored.
 */
export const SyncHubInstance = Context.Reference<string | undefined>("causalog/SyncHubInstance", {
	defaultValue: () => undefined,
})


/**
 * A refused event's reason: the error's tag, or the admission refusal an
 * `AuthorizationError` names (`metadata.refusal`, as `DeprecatedTagFromCurrentDevice`).
 */
const refusalOf = (error: ChainError): string =>
	error._tag === "AuthorizationError" && typeof error.metadata?.["refusal"] === "string"
		? error.metadata["refusal"]
		: error._tag

/**
 * A chain's result (`docs/spec/sync-protocol.md` §5): judged, one verdict
 * per event (`admitted`, `quarantined` or `refused`), with the hub commit
 * token when an event was admitted and the first refusal's error when one
 * was refused; refused for good, every event `refused`; not processed now
 * (a retryable error), no verdicts.
 */
export const chainResult = ({ chain, result }: ChainOutcome): ChainResult => {
	if (Result.isSuccess(result)) {
		const { verdicts, position, refusal } = result.success
		return {
			chainId: chain.chainId,
			verdicts,
			...(verdicts.some((v) => v.verdict === "admitted") ? { token: { position } } : {}),
			...(refusal === undefined ? {} : { error: refusal }),
		}
	}
	const error = result.failure
	return {
		chainId: chain.chainId,
		verdicts: isRetryable(error)
			? []
			: chain.events.map((event) => ({
					eventId: EventIdSchema.make(event.id),
					verdict: "refused",
					reason: refusalOf(error),
				})),
		error,
	}
}

/**
 * A result as a device before version 6 reads it (`docs/spec/sync-protocol.md`
 * §13): admission's `AuthorMismatch` and `AuthoringClassRefused`, new in
 * version 6, are a final `SyncPersistenceError` naming them; the verdicts,
 * whose reason is a free string, are the same.
 */
export const beforeAuthorship = (result: ChainResult): ChainResult => {
	const error = result.error
	if (error === undefined || (error._tag !== "AuthorMismatch" && error._tag !== "AuthoringClassRefused")) return result
	return {
		...result,
		error: new SyncPersistenceError({
			chainId: result.chainId,
			message: `${error._tag}: ${error.tag} ${error.eventId}`,
			retryable: false,
		}),
	}
}

/** The caller's id for the span's `enduser.id`: its actor's account, when it has one. */
const callerId = (actor: Actor.Value): string | undefined => actor.principals.account

/** The protocol version a request names (its header; the middleware has refused any outside the window). */
const requestVersion = (headers: Readonly<Record<string, string | undefined>>): number =>
	parseProtocolHeader(headers[SYNC_PROTOCOL_HEADER]) ?? PROTOCOL_VERSION

/**
 * Every SubmitBatch, FetchEvent and FetchByFilter is admitted or served for
 * the signed-in caller (its `Actor`, from the authentication middleware), by the hub's
 * options (`Sync.hub`); a `SyncServerLive` hub judges no caller.
 */
const handlers = EventSyncRpcs.toLayer(
	Effect.gen(function* () {
		const syncServer = yield* SyncServer
		const maxBytes = yield* SyncMaxBatchBytes
		const hubInstanceOverride = yield* SyncHubInstance
		const prefix = yield* SyncSpanPrefix

		/**
		 * The hub instance and its backup-safe watermark (T51). A failure to read
		 * them fails no call: the answer goes without the watermark (devices
		 * then delete nothing new), and the instance falls back to the host's
		 * or "unknown".
		 */
		const watermark = syncServer.watermark().pipe(
			Effect.map(({ storeInstance, backupSafe }) => ({
				hubInstance: hubInstanceOverride ?? storeInstance,
				backupSafe: Option.some(backupSafe),
			})),
			Effect.catch((e) =>
				Effect.logWarning(`[sync] could not read the backup-safe watermark: ${String(e)}`).pipe(
					Effect.as({ hubInstance: hubInstanceOverride ?? "unknown", backupSafe: Option.none<Position>() })
				)
			)
		)

		/** The caller's actor, as the authentication middleware provided it; none without one. */
		const currentCaller = Effect.map(
			Effect.serviceOption(Actor.Any),
			Option.match({ onNone: (): Caller | undefined => undefined, onSome: (actor): Caller => ({ actor }) })
		)

		return {
			Handshake: ({ protocolVersion, registry, origin }) =>
				Effect.gen(function* () {
					const refused = checkProtocolVersion(protocolVersion)
					if (refused !== undefined) return yield* refused
					// The registry the device presents is kept, not trusted: its next
					// acknowledged sync records it, if it moves forward (EV02). A
					// failure to keep it does not fail the handshake.
					if (origin !== undefined) {
						yield* syncServer
							.present(origin, registry)
							.pipe(
								Effect.catch((e) =>
									Effect.logWarning(`[sync] could not keep device ${origin}'s presented registry: ${String(e)}`)
								)
							)
					}
					// Version 4 announces the alias-map version; an older version's answer is as it was.
					const aliasVersion =
						protocolVersion >= ALIASES_PROTOCOL_VERSION
							? yield* syncServer.aliasVersion.pipe(Effect.orElseSucceed(() => 0))
							: undefined
					const { hubInstance, backupSafe } = yield* watermark
					return {
						protocolVersion,
						minimumVersion: MINIMUM_PROTOCOL_VERSION,
						hubInstance,
						serverTime: yield* DateTime.now,
						...(aliasVersion === undefined ? {} : { aliasVersion }),
						...(protocolVersion >= WATERMARK_PROTOCOL_VERSION && Option.isSome(backupSafe)
							? { backupSafe: backupSafe.value }
							: {}),
					}
				}),

			SubmitBatch: (request, { headers }) =>
				Effect.gen(function* () {
					const version = requestVersion(headers)
					const bytes = encodedBatchBytes(request.chains)
					// The batch as the RPC span's attributes: one wide event per sync batch.
					const caller = Option.flatMap(yield* Effect.serviceOption(Actor.Any), (c) =>
						Option.fromUndefinedOr(callerId(c))
					)
					yield* Effect.annotateCurrentSpan({
						[`${prefix}.chains`]: request.chains.length,
						[`${prefix}.events`]: request.chains.reduce((n, chain) => n + chain.events.length, 0),
						[`${prefix}.bytes`]: bytes,
						...Option.match(caller, {
							onNone: () => ({}),
							onSome: (id) => ({ "enduser.id": id }),
						}),
					})
					if (bytes > maxBytes) {
						yield* Effect.annotateCurrentSpan(`${prefix}.outcome`, "too_large")
						yield* Effect.logWarning(
							`[sync] batch refused: ${bytes} bytes over ${maxBytes} (${request.chains.length} chains)`
						)
						return yield* new BatchTooLargeError({
							bytes,
							maxBytes,
							chains: request.chains.length,
						})
					}
					const outcomes = yield* syncServer.processBatch(request, yield* currentCaller)
					const failed = outcomes.filter((o) => Result.isFailure(o.result)).length
					yield* Effect.annotateCurrentSpan({
						[`${prefix}.outcome`]: failed === 0 ? "ok" : failed === outcomes.length ? "failed" : "partial",
						[`${prefix}.acked`]: outcomes.length - failed,
						[`${prefix}.failed`]: failed,
						[`${prefix}.protocol`]: version,
					})
					const answered = outcomes.map(chainResult)
					const results = version < AUTHORSHIP_PROTOCOL_VERSION ? answered.map(beforeAuthorship) : answered
					if (version < WATERMARK_PROTOCOL_VERSION) return { results, serverTime: yield* DateTime.now }
					// Read after the batch is stored, so the watermark covers what it can.
					const { hubInstance, backupSafe } = yield* watermark
					return {
						results,
						serverTime: yield* DateTime.now,
						hubInstance,
						...(Option.isSome(backupSafe) ? { backupSafe: backupSafe.value } : {}),
					}
				}),

			FetchEvent: ({ eventId }) =>
				Effect.flatMap(currentCaller, (c) => syncServer.fetchEvent({ eventId }, c)),

			FetchByFilter: (payload) =>
				Effect.flatMap(currentCaller, (c) => syncServer.fetchByFilter(payload, c)),

			FetchAliases: (payload) =>
				Effect.flatMap(currentCaller, (c) => syncServer.fetchAliases(payload, c)),

			// Version 1 only, and version 1 has left the window: a device is told
			// the RPC ended at version 1.
			IsProcessed: () => Effect.fail(new ProtocolTooNew({ maximum: 1 })),
		}
	})
)

/**
 * The sync RPC handlers, with the hub half of the protocol version check
 * (`SyncProtocolMiddleware`). The host provides the authentication middleware
 * (`syncAuthentication()` with its `Authentication` provider, or its own).
 */
export const EventSyncHandlers = Layer.merge(handlers, SyncProtocolCheck)
