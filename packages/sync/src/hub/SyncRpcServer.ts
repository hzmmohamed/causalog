/**
 * Wires EventSyncRpcs handlers to SyncServer business logic.
 * Provide this layer to an RpcServer to serve the sync protocol.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Context, DateTime, Effect, Layer, Result, Option, Ref } from "effect"

import { EventIdSchema } from "causalog/store"
import {
	BatchTooLargeError,
	checkProtocolVersion,
	encodedBatchBytes,
	MINIMUM_PROTOCOL_VERSION,
	parseProtocolHeader,
	PROTOCOL_VERSION,
	SYNC_MAX_BATCH_BYTES,
	SYNC_PROTOCOL_HEADER,
	SyncProtocol,
} from "../protocol/SyncProtocol.js"
import { DuplicateChainError, ProtocolTooNew } from "causalog/internal"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { CurrentUserTag, SyncProtocolCheck } from "../protocol/SyncRpcMiddleware.js"
import { SyncGatekeeper, SyncServer } from "./SyncServer.js"

import type { ChainResultV1 } from "../protocol/SyncProtocol.js"
import type { ChainResult } from "causalog/internal"
import type { ChainOutcome } from "./SyncServer.js"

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
 * This hub instance's id, as `Handshake` answers it: a random UUID per process
 * by default; the host may provide a stable one.
 */
export const SyncHubInstance = Context.Reference<string>("causalog/SyncHubInstance", {
	defaultValue: () => crypto.randomUUID(),
})

/**
 * A chain's version 2 result (`docs/spec/sync-protocol.md` §5): stored, every
 * event `admitted` with the hub commit token; refused for good, every event
 * `refused`; not processed now (a retryable error), no verdicts.
 */
export const chainResult = ({ chain, result }: ChainOutcome): ChainResult => {
	if (Result.isSuccess(result)) {
		return {
			chainId: chain.chainId,
			verdicts: chain.events.map((event) => ({ eventId: EventIdSchema.make(event.id), verdict: "admitted" })),
			token: { position: result.success.position },
		}
	}
	const error = result.failure
	return {
		chainId: chain.chainId,
		verdicts: SyncProtocol.isRetryable(error)
			? []
			: chain.events.map((event) => ({
					eventId: EventIdSchema.make(event.id),
					verdict: "refused",
					reason: error._tag,
				})),
		error,
	}
}

/**
 * The version 1 adapter (`docs/spec/sync-protocol.md` §13): a chain's result
 * in version 1's shape, from the version 2 outcome. A chain whose events the
 * hub held before this request is version 1's `DuplicateChainError`.
 */
export const chainResultV1 = ({ chain, result }: ChainOutcome, heldBefore: boolean): ChainResultV1 =>
	Result.isFailure(result)
		? { _tag: "Error", error: result.failure }
		: heldBefore
			? {
					_tag: "Error",
					error: new DuplicateChainError({ chainId: chain.chainId, originalAckTime: result.success.persistedAt }),
				}
			: {
					_tag: "Ack",
					ack: {
						chainId: chain.chainId,
						serverSequence: result.success.sequence,
						persistedAt: result.success.persistedAt,
						eventCount: chain.events.length,
					},
				}

/** The protocol version a request names (its header; the middleware has refused any outside the window). */
const requestVersion = (headers: Readonly<Record<string, string | undefined>>): number =>
	parseProtocolHeader(headers[SYNC_PROTOCOL_HEADER]) ?? PROTOCOL_VERSION

/**
 * When the application provides a `SyncGatekeeper` (to this layer), every
 * SubmitBatch, FetchEvent and FetchByFilter is authorized for the signed-in
 * caller (`CurrentUser`, from the auth middleware).
 */
const handlers = EventSyncRpcs.toLayer(
	Effect.gen(function* () {
		const syncServer = yield* SyncServer
		const maxBytes = yield* SyncMaxBatchBytes
		const hubInstance = yield* SyncHubInstance
		const gatekeeper = yield* Effect.serviceOption(SyncGatekeeper)
		// Version 1's `IsProcessed` only: the chains this hub process stored. The
		// store keeps no chain ids, so this answers as version 1 did (per
		// process); it goes when version 1 leaves the window.
		const storedChains = yield* Ref.make<ReadonlySet<string>>(new Set())
		yield* Effect.logInfo(
			Option.isSome(gatekeeper)
				? "[sync] gatekeeper on: batches and fetches are authorized per caller"
				: "[sync] no gatekeeper: callers are authenticated only"
		)

		const callerGate = Option.match(gatekeeper, {
			onNone: () => Effect.succeed(undefined),
			onSome: (keeper) => Effect.flatMap(CurrentUserTag, (caller) => keeper.forCaller(caller)),
		})

		return {
			Handshake: ({ protocolVersion }) =>
				Effect.gen(function* () {
					const refused = checkProtocolVersion(protocolVersion)
					if (refused !== undefined) return yield* refused
					return {
						protocolVersion,
						minimumVersion: MINIMUM_PROTOCOL_VERSION,
						hubInstance,
						serverTime: yield* DateTime.now,
					}
				}),

			SubmitBatch: (payload, { headers }) =>
				Effect.gen(function* () {
					const version = requestVersion(headers)
					const bytes = encodedBatchBytes(payload.chains)
					// The batch as the RPC span's attributes: one wide event per sync batch.
					const caller = yield* Effect.serviceOption(CurrentUserTag)
					yield* Effect.annotateCurrentSpan({
						"routelab.sync.chains": payload.chains.length,
						"routelab.sync.events": payload.chains.reduce((n, chain) => n + chain.events.length, 0),
						"routelab.sync.bytes": bytes,
						...Option.match(caller, {
							onNone: () => ({}),
							onSome: (user) => ({ "enduser.id": user.sub }),
						}),
					})
					if (bytes > maxBytes) {
						yield* Effect.annotateCurrentSpan("routelab.sync.outcome", "too_large")
						yield* Effect.logWarning(
							`[sync] batch refused: ${bytes} bytes over ${maxBytes} (${payload.chains.length} chains)`
						)
						return yield* new BatchTooLargeError({
							bytes,
							maxBytes,
							chains: payload.chains.length,
						})
					}
					const gate = yield* callerGate
					// Version 1 tells a resent chain apart (`DuplicateChainError`): which
					// chains' events the hub held before this request.
					const heldBefore =
						version === 1
							? yield* Effect.forEach(payload.chains, (chain) =>
									chain.events.length === 0
										? Effect.succeed(false)
										: syncServer.holdsAll(chain.events.map((event) => event.id))
								)
							: []
					const outcomes = yield* syncServer.processBatch(payload, gate)
					yield* Ref.update(storedChains, (stored) => {
						const next = new Set(stored)
						for (const o of outcomes) if (Result.isSuccess(o.result)) next.add(o.chain.chainId)
						return next
					})
					const failed = outcomes.filter((o) => Result.isFailure(o.result)).length
					yield* Effect.annotateCurrentSpan({
						"routelab.sync.outcome":
							failed === 0 ? "ok" : failed === outcomes.length ? "failed" : "partial",
						"routelab.sync.acked": outcomes.length - failed,
						"routelab.sync.failed": failed,
						"causalog.sync.protocol": version,
					})
					const serverTime = yield* DateTime.now
					return version === 1
						? {
								results: outcomes.map((o, i) => chainResultV1(o, heldBefore[i] === true)),
								serverTime,
							}
						: { results: outcomes.map(chainResult), serverTime }
				}),

			FetchEvent: ({ eventId }) =>
				Effect.flatMap(callerGate, (gate) => syncServer.fetchEvent({ eventId }, gate)),

			FetchByFilter: (payload) =>
				Effect.flatMap(callerGate, (gate) => syncServer.fetchByFilter(payload, gate)),

			// Version 1 only: a version 2 device is told the RPC ends at version 1.
			IsProcessed: ({ chainId }, { headers }) =>
				requestVersion(headers) === 1
					? Ref.get(storedChains).pipe(Effect.map((stored) => ({ processed: stored.has(chainId) })))
					: Effect.fail(new ProtocolTooNew({ maximum: 1 })),
		}
	})
)

/**
 * The sync RPC handlers, with the hub half of the protocol version check
 * (`SyncProtocolMiddleware`). The host provides the authentication middleware.
 */
export const EventSyncHandlers = Layer.merge(handlers, SyncProtocolCheck)
