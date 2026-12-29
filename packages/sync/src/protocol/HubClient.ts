/**
 * The {@link Hub} port over the sync RPCs (`EventSyncRpcs`): what a device
 * uses to talk to its hub across the network.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect, Layer, Schema } from "effect"

import { BatchTooLarge, ChainTooLarge, Hub, HubUnreachable } from "causalog/sync-ports"

import {
	encodedChainBytes,
	type SizedChain,
	splitByBytes,
	SYNC_MAX_BATCH_BYTES,
} from "./SyncProtocol.js"

import type { RpcClient, RpcClientError } from "effect/rpc"
import type { AuthenticationUnavailable } from "causalog"

import type { EventSyncRpcs } from "./SyncRpc.js"
import type { ChainReply, ChainResult, EventChain, HubService, HubWatermark, SubmitReplies, SyncError } from "causalog/sync-ports"

/** A chain the device answers for itself (not sent, or too large): no verdicts. */
const ownReply = (chainId: string, error: SyncError): ChainReply => ({ chainId, verdicts: [], error })

// ============================================================================
// Batches within a byte cap
// ============================================================================

const isBatchTooLarge = Schema.is(BatchTooLarge)

/** One chain's fate in {@link submitWithinBytes}: the hub's verdict, or not sent. */
type ChainOutcome =
	| { readonly index: number; readonly verdict: ChainReply }
	| { readonly index: number; readonly unsent: string }

/**
 * Submit `chains` in batches of at most `maxBytes` (their JSON encoding,
 * `encodedChainBytes`), one after the other, and answer one reply per chain
 * in the input's order: what a hub's `submit` ({@link Hub}) must return. The hub's results are paired with the chains by `chainId`; a chain
 * the hub answered nothing for gets a retryable reply.
 *
 * - A chain over the cap alone is never sent: its verdict is a
 *   {@link ChainTooLarge}, final, so the worker parks it instead of
 *   retrying it forever.
 * - A batch the hub refuses as too large (its cap is lower than ours) is
 *   halved and the halves sent; a single chain it refuses is too large.
 * - A transport failure stops the run. With nothing answered it fails the call
 *   ({@link HubUnreachable}: counts against no event); after an answer,
 *   the chains not sent get a retryable verdict (not evidence against them)
 *   and the answered ones keep theirs, so their acks are not lost.
 *
 * **Example** (Sending chains within a byte cap)
 *
 * ```ts
 * import { HubClient, SyncProtocol, type BatchTooLarge, type EventChain } from "@causalog/sync"
 * import type { ChainResult } from "causalog/sync-ports"
 * import type { Effect } from "effect"
 *
 * declare const chains: ReadonlyArray<EventChain>
 * declare const send: (batch: ReadonlyArray<EventChain>) => Effect.Effect<ReadonlyArray<ChainResult>, BatchTooLarge>
 *
 * export const replies = HubClient.submitWithinBytes({ chains, maxBytes: SyncProtocol.SYNC_MAX_BATCH_BYTES, send })
 * // Effect<ReadonlyArray<ChainReply>, HubUnreachable>: one reply per chain, in order
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const submitWithinBytes = <E>(options: {
	readonly chains: ReadonlyArray<EventChain>
	readonly maxBytes: number
	/** One SubmitBatch. Fails with `BatchTooLarge` (the hub's verdict) or a transport failure. */
	readonly send: (
		chains: ReadonlyArray<EventChain>
	) => Effect.Effect<ReadonlyArray<ChainResult>, BatchTooLarge | E>
}): Effect.Effect<ReadonlyArray<ChainReply>, HubUnreachable> => {
	const { batches, oversized } = splitByBytes(options.chains, options.maxBytes, encodedChainBytes)

	const tooLarge = (c: SizedChain<EventChain>, maxBytes: number): ChainOutcome => ({
		index: c.index,
		verdict: ownReply(c.chain.chainId, new ChainTooLarge({ chainId: c.chain.chainId, bytes: c.bytes, maxBytes })),
	})

	const sendGroup = (
		group: ReadonlyArray<SizedChain<EventChain>>
	): Effect.Effect<ReadonlyArray<ChainOutcome>> =>
		options.send(group.map((c) => c.chain)).pipe(
			Effect.map((results) => {
				const byChain = new Map(results.map((result) => [result.chainId, result] as const))
				return group.map((c): ChainOutcome => {
					const verdict = byChain.get(c.chain.chainId)
					return verdict === undefined
						? { index: c.index, unsent: "the hub answered no result for this chain" }
						: { index: c.index, verdict }
				})
			}),
			Effect.catch((error: BatchTooLarge | E) => {
				if (isBatchTooLarge(error)) {
					return group.length === 1
						? Effect.succeed(
								// Over the hub's byte cap, the cap; over another budget, the device's own.
								group.map((c) => tooLarge(c, error.budget === "bytes" ? error.limit : options.maxBytes))
							)
						: sendGroups([
								group.slice(0, Math.ceil(group.length / 2)),
								group.slice(Math.ceil(group.length / 2)),
							])
				}
				return Effect.succeed(
					group.map((c): ChainOutcome => ({ index: c.index, unsent: String(error) }))
				)
			})
		)

	/** One group after the other; after a transport failure the rest are not sent. */
	const sendGroups = (
		groups: ReadonlyArray<ReadonlyArray<SizedChain<EventChain>>>
	): Effect.Effect<ReadonlyArray<ChainOutcome>> =>
		Effect.reduce(
			groups,
			(): ReadonlyArray<ChainOutcome> => [],
			(done, group) =>
				done.some((o) => "unsent" in o)
					? Effect.succeed([
							...done,
							...group.map((c): ChainOutcome => ({ index: c.index, unsent: "not sent" })),
						])
					: Effect.map(sendGroup(group), (outcomes) => [...done, ...outcomes])
		)

	return Effect.gen(function* () {
		const outcomes = [
			...oversized.map((c) => tooLarge(c, options.maxBytes)),
			...(yield* sendGroups(batches)),
		]
		const firstUnsent = outcomes.find((o) => "unsent" in o)
		if (
			firstUnsent !== undefined &&
			"unsent" in firstUnsent &&
			!outcomes.some((o) => "verdict" in o)
		) {
			return yield* new HubUnreachable({ message: firstUnsent.unsent })
		}
		const byIndex = new Map(outcomes.map((o) => [o.index, o] as const))
		return options.chains.map((chain, index): ChainReply => {
			const outcome = byIndex.get(index)
			return outcome !== undefined && "verdict" in outcome
				? outcome.verdict
				: ownReply(
						chain.chainId,
						new HubUnreachable({
							message: `not sent: ${outcome !== undefined && "unsent" in outcome ? outcome.unsent : "no outcome"}`,
						})
					)
		})
	})
}

/** The typed errors a hub answers a call with; anything else is {@link HubUnreachable}. */
const HUB_ERRORS = new Set([
	"ProtocolTooOld",
	"ProtocolTooNew",
	"SyncAuthDenied",
	"EventNotFound",
	"StorageUnreachable",
	"StorageBusy",
	"PositionFromAnotherInstance",
	"FetchFilterMissing",
	"BatchTooLarge",
])

/**
 * Keeps the hub's typed errors and turns everything else the client fails with
 * (a transport failure, an answer that did not decode, the hub's identity
 * provider unreachable: `AuthenticationUnavailable`) into {@link HubUnreachable}:
 * each is a state the device waits out.
 */
const classify = <E>(
	error: E
): Exclude<E, RpcClientError.RpcClientError | AuthenticationUnavailable> | HubUnreachable =>
	typeof error === "object" && error !== null && "_tag" in error && HUB_ERRORS.has(String(error._tag))
		? (error as Exclude<E, RpcClientError.RpcClientError | AuthenticationUnavailable>)
		: new HubUnreachable({ message: String(error), cause: error })

/**
 * What {@link rpc} needs besides the client.
 *
 * @since 0.1.0
 * @experimental
 */
export interface RpcHubOptions {
	/** The device every `SubmitBatch` names as its `origin` (DR-25). */
	readonly origin: string
	/** The largest batch to send, in bytes of its chains' JSON encoding; `SYNC_MAX_BATCH_BYTES` by default. */
	readonly maxBytes?: number
}

/**
 * The hub behind an RPC client of `EventSyncRpcs`. The client carries the
 * protocol version header and the credentials (its middlewares, the host's).
 *
 * `submit` sends the chains in batches within `maxBytes`
 * ({@link submitWithinBytes}), halving a batch the hub refuses as too large; an
 * answer that does not decode counts as no answer.
 *
 * **Example** (A hub over HTTP)
 *
 * ```ts
 * import { HubClient, SyncRpc } from "@causalog/sync"
 * import { Effect } from "effect"
 * import { RpcClient, RpcSerialization } from "effect/rpc"
 *
 * export const hub = Effect.gen(function* () {
 *   const client = yield* RpcClient.make(SyncRpc.EventSyncRpcs)
 *   return HubClient.rpc(client, { origin: "phone-1" })
 * }).pipe(
 *   Effect.provide(RpcClient.layerProtocolHttp({ url: "https://hub.example.com/sync" })),
 *   Effect.provide(RpcSerialization.layerNdjson)
 * )
 * // Effect<HubService, never, HttpClient | the middlewares | Scope>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const rpc = (
	client: RpcClient.FromGroup<typeof EventSyncRpcs, RpcClientError.RpcClientError>,
	options: RpcHubOptions
): HubService => ({
	handshake: (request) => client.Handshake(request).pipe(Effect.mapError(classify)),

	submit: (chains) =>
		Effect.suspend(() => {
			// The last answered batch's watermark (protocol version 4, T51).
			let watermark: HubWatermark | undefined
			return submitWithinBytes({
				chains,
				maxBytes: options.maxBytes ?? SYNC_MAX_BATCH_BYTES,
				send: (batch) =>
					client.SubmitBatch({ chains: batch, origin: options.origin }).pipe(
						Effect.mapError(classify),
						Effect.map((response) => {
							if (response.hubInstance !== undefined && response.backupSafe !== undefined)
								watermark = { hubInstance: response.hubInstance, backupSafe: response.backupSafe }
							return response.results
						})
					),
			}).pipe(Effect.map((results): SubmitReplies => ({ results, watermark })))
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

	fetchAliases: (after) => client.FetchAliases({ after }).pipe(Effect.mapError(classify)),
})

/**
 * {@link rpc} as a layer.
 *
 * **Example** (Providing the hub to a device)
 *
 * ```ts
 * import { HubClient, SyncRpc } from "@causalog/sync"
 * import type { RpcClient, RpcClientError } from "effect/rpc"
 *
 * declare const client: RpcClient.FromGroup<typeof SyncRpc.EventSyncRpcs, RpcClientError.RpcClientError>
 *
 * export const HubLive = HubClient.layerRpc(client, { origin: "phone-1" })
 * // Layer<Hub>: the device's push and pull go through `client`
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerRpc = (
	client: RpcClient.FromGroup<typeof EventSyncRpcs, RpcClientError.RpcClientError>,
	options: RpcHubOptions
): Layer.Layer<Hub> => Layer.succeed(Hub, rpc(client, options))
