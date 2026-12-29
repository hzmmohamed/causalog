/**
 * Rewrites catches a device up with the hub's history rewrites
 * (`docs/architecture/evolution.md` §5, `docs/spec/sync-protocol.md` §4 and
 * §15): {@link follow} opens a session (`Handshake`), and when the hub's
 * alias-map version is ahead of the device's it fetches the rewrites it lacks
 * (`FetchAliases`) and swaps each into the device's store, oldest first.
 *
 * ```ts
 * import { Effect } from "effect"
 * import { PushWorker, Rewrites } from "@causalog/sync/device"
 *
 * declare const transforms: ReadonlyArray<Rewrites.RegisteredTransform>
 *
 * // Follow the hub's rewrites before the push, so what the device wrote below a rewritten event goes under its new id.
 * export const session = Effect.gen(function* () {
 *   const followed = yield* Rewrites.follow({ transforms, origin: "courier-phone-17" })
 *   yield* PushWorker.pushOnce({ batchSize: 100, maxEventsPerBatch: 500 })
 *   return followed.applied.map((rewrite) => rewrite.by) // "transform" or "hub", for each rewrite
 * })
 * ```
 *
 * For each rewrite the device either
 *
 * - **plans it itself**, when the rewrite's transform is registered with the
 *   device (`transforms`, by name, with the rewrite key its salts derive
 *   from): the same deterministic plan the hub made, over the events the
 *   device holds. If it does not give the hub's new id for every id both
 *   hold, the device takes the hub's events instead;
 * - or **takes the hub's events**: the new event of every id the hub's map
 *   names (`FetchEvent`), and its own events below them re-hashed with their
 *   backlinks renamed (`Rewrite.follow`).
 *
 * Either way the rewrite is recorded under the hub's id, so the device's
 * alias-map version then equals the hub's and a second run does nothing.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect, Option } from "effect"

import { Rewrite } from "causalog"
import type { RewriteTransformInvalid } from "causalog"
import { EventStoreReader } from "causalog/store"
import { AliasTable } from "causalog/store/authoring"
import type { Registry } from "causalog"
import type { RewriteRecord } from "causalog/store/authoring"
import { Hub } from "causalog/sync-ports"
import type { ReplicatedEventRefused } from "causalog/internal"
import type { HubCallError, WireRewrite } from "causalog/sync-ports"
import type { EventNotFound, ReadFailure, StorageFailure } from "causalog"

import { handshakeRequest } from "../protocol/SyncProtocol.js"

/**
 * A transform the device can run itself, by its name, with the key its derived salts come from.
 *
 * @since 0.1.0
 * @experimental
 */
export interface RegisteredTransform {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry and tags vary per transform
	readonly transform: Rewrite.Transform<any, any>
	/** The rewrite key (`Rewrite.plan`'s `rewriteKey`); needed only by a transform that derives salts or nonces. */
	readonly rewriteKey?: Uint8Array
}

/**
 * Options of {@link follow}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface FollowOptions {
	/** The transforms this device runs itself, matched to the hub's rewrites by name. */
	readonly transforms?: ReadonlyArray<RegisteredTransform>
	/** The device's origin, named in the handshake. */
	readonly origin?: string
}

/**
 * How the device applied one rewrite: its own plan, or the hub's events.
 *
 * @since 0.1.0
 * @experimental
 */
export type FollowedBy = "transform" | "hub"

/**
 * What {@link follow} did.
 *
 * @since 0.1.0
 * @experimental
 */
export interface FollowResult {
	/** The hub's alias-map version, as its handshake announced it (0 from a hub before version 4). */
	readonly hubVersion: number
	/** The rewrites applied, oldest first. */
	readonly applied: ReadonlyArray<{
		readonly record: RewriteRecord
		readonly by: FollowedBy
		readonly inserted: number
		readonly removed: number
	}>
}

/**
 * What {@link follow} can fail with.
 *
 * @since 0.1.0
 * @experimental
 */
export type FollowError =
	| HubCallError
	| ReadFailure
	| StorageFailure
	| EventNotFound
	| ReplicatedEventRefused
	| RewriteTransformInvalid

/** Whether `plan` gives the hub's new id for every id of the hub's map the device holds. */
const agrees = (plan: Rewrite.RewritePlan, hub: WireRewrite, held: ReadonlySet<string>): boolean =>
	hub.aliases.every(([oldId, newId]) => !held.has(oldId) || (plan.aliases.get(oldId) ?? oldId) === newId)

/**
 * Catches the device's store up with the hub's history rewrites (see the module's comment).
 *
 * **Example** (Catching up with the hub's rewrites)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Rewrites } from "@causalog/sync/device"
 *
 * declare const transforms: ReadonlyArray<Rewrites.RegisteredTransform>
 *
 * export const caughtUp = Effect.gen(function* () {
 *   const result = yield* Rewrites.follow({ transforms, origin: "courier-phone-17" })
 *   return { version: result.hubVersion, applied: result.applied.length } // nothing applied when already caught up
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const follow = (
	options: FollowOptions = {}
): Effect.Effect<FollowResult, FollowError, Hub | AliasTable | EventStoreReader> =>
	Effect.gen(function* () {
		const hub = yield* Hub
		const aliases = yield* AliasTable
		const reader = yield* EventStoreReader
		const store = yield* Effect.context<AliasTable | EventStoreReader>()
		const registry: Registry.Any = reader.registry

		const session = yield* hub.handshake(handshakeRequest(registry, options.origin))
		const hubVersion = session.aliasVersion ?? 0
		const local = yield* aliases.rewrites()
		if (hubVersion <= local.length) return { hubVersion, applied: [] }

		const fetched = yield* hub.fetchAliases(local.length)
		const done = new Set(local.map((record) => record.id))
		const applied: Array<FollowResult["applied"][number]> = []
		for (const rewrite of fetched.rewrites) {
			if (done.has(rewrite.id)) continue
			const hubMap = new Map<string, string>(rewrite.aliases.map(([oldId, newId]) => [oldId, newId]))
			const registered = options.transforms?.find((entry) => entry.transform.name === rewrite.transform)
			let plan: Rewrite.RewritePlan | undefined
			let by: FollowedBy = "hub"
			if (registered !== undefined) {
				const own = yield* Rewrite.plan(
					store,
					registered.transform,
					registered.rewriteKey === undefined ? {} : { rewriteKey: registered.rewriteKey }
				)
				const held = new Set(
					yield* Effect.forEach(rewrite.aliases, ([oldId]) =>
						reader.findById(oldId).pipe(
							Effect.map(Option.flatMap((event) => (event.aliasOf === undefined ? Option.some(oldId) : Option.none())))
						)
					).pipe(Effect.map((ids) => ids.flatMap((id) => (Option.isSome(id) ? [id.value] : []))))
				)
				if (agrees(own, rewrite, held)) {
					plan = own
					by = "transform"
				} else {
					yield* Effect.logWarning(
						`[Rewrites] the device's plan of ${rewrite.transform} disagrees with the hub's map: taking the hub's events`
					)
				}
			}
			if (plan === undefined) {
				plan = yield* Rewrite.follow(store, { transform: rewrite.transform, aliases: hubMap }, (id) =>
					hub.fetchEvent(id)
				)
			}
			// The hub's map for ids the device does not hold too: a later read of one resolves.
			const merged = new Map<string, string>(hubMap)
			for (const [oldId, newId] of plan.aliases) merged.set(oldId, newId)
			const result = yield* aliases.swap({
				id: rewrite.id,
				transform: rewrite.transform,
				appliedAt: rewrite.appliedAt,
				events: plan.events,
				aliases: merged,
			})
			done.add(rewrite.id)
			applied.push({ record: result.record, by, inserted: result.inserted, removed: result.removed })
		}
		return { hubVersion, applied }
	}).pipe(Effect.withSpan("Rewrites.follow"))
