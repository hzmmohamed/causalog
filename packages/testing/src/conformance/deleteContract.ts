import { EventStore, Registry } from "causalog"
import { DraftEventChain, makeLineageEventFilter, Prunable } from "causalog/store"
import { encodePosition, SyncQueue, SyncStatus, SyncWatermark } from "../internal/coreSource.js"
import type { EventIdBrand } from "causalog"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Option, Schema as S, Stream } from "effect"


import type { ConformanceStore } from "./store.js"

/**
 * `deleteEvents`, the same in every store (rules in EventDeletion.ts): a
 * synced or local-only event with no stored descendant outside the call goes;
 * a pending one or one with such a descendant refuses the whole call, and so
 * does an event of a negating tag whose target stays (`NEGATES_HELD`). On a
 * device store (one that provides `SyncWatermark`), a synced event goes only
 * below the hub's backup-safe watermark (`ABOVE_BACKUP_WATERMARK`, T51).
 */

/** A hub position at `seq` (instance-less, as hub commit tokens are). */
const hubAt = (seq: number) => encodePosition({ v: 1, kind: "seq", seq })

/**
 * Records `ids` synced, acknowledged at hub sequence 1, and on a device store
 * the hub's backup-safe watermark at 1: below it, so they may go.
 */
export const syncedBelowWatermark = (ids: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const queue = yield* SyncQueue
		yield* queue.recordSyncOutcome(ids, { _tag: "Synced", token: { position: hubAt(1) } })
		const watermark = yield* Effect.serviceOption(SyncWatermark)
		if (Option.isSome(watermark)) yield* watermark.value.recordWatermark({ hubInstance: "hub-1", backupSafe: hubAt(1) })
	})

const deleteRegistry = Registry.define({
	Test: {
		Network: { payload: { name: S.String }, oneFactPer: ["name"] },
		Item: { payload: { name: S.String }, backlinks: { network: "Network" }, oneFactPer: ["name", "network"] },
		Fix: { payload: { at: S.Number }, backlinks: { network: "Network" }, oneFactPer: ["at", "network"] },
		Draft: { payload: { answer: S.String }, backlinks: { item: "Item" }, oneFactPer: ["answer", "item"] },
		// Negates a fix (with `negatingTags`): the fix no longer counts.
		Retraction: { payload: { why: S.String }, backlinks: { fix: "Fix" }, oneFactPer: ["fix"] },
	},
})

const LOCAL_ONLY = { localOnlyTags: ["Draft"] } as const
const NEGATING = { negatingTags: ["Retraction"] } as const

/** The seed, every event synced, and a retraction of `fix1`, synced too (so nothing is pending). */
const seedRetracted = Effect.gen(function* () {
	const byName = yield* seed
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(deleteRegistry).add("retraction", {
			tag: "Retraction",
			payload: { why: "w" },
			backlinks: { fix: byName.fix1 },
		})
	)
	yield* syncedBelowWatermark([byName.network, byName.item, byName.fix1, byName.fix2, ids.retraction])
	return { ...byName, retraction: ids.retraction }
})

const retractions = Effect.flatMap(EventStore, (store) =>
	store
		.query(makeLineageEventFilter(deleteRegistry, "Retraction", {}))
		.pipe(
			Effect.flatMap(Stream.runCollect),
			Effect.map((events) => Array.from(events, (e) => String(e.id)))
		)
)

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids: byName } = yield* store.append(
		DraftEventChain.create(deleteRegistry)
			.add("network", { tag: "Network", payload: { name: "n" }, backlinks: {} })
			.add("item", (ctx) => ({
				tag: "Item",
				payload: { name: "i" },
				backlinks: { network: ctx.refs.network },
			}))
			.add("fix1", (ctx) => ({
				tag: "Fix",
				payload: { at: 1 },
				backlinks: { network: ctx.refs.network },
			}))
			.add("fix2", (ctx) => ({
				tag: "Fix",
				payload: { at: 2 },
				backlinks: { network: ctx.refs.network },
			}))
			.add("draft", (ctx) => ({
				tag: "Draft",
				payload: { answer: "a" },
				backlinks: { item: ctx.refs.item },
			}))
	)
	return byName
})

const idsOf = (tag: "Fix" | "Draft" | "Item", network: EventIdBrand<"Network">) =>
	Effect.flatMap(EventStore, (store) =>
		store
			.query(makeLineageEventFilter(deleteRegistry, tag, { lineage: { Network: [network] } }))
			.pipe(
				Effect.flatMap(Stream.runCollect),
				Effect.map((events) => Array.from(events, (e) => String(e.id)).sort())
			)
	)

const refusalOf = (ids: ReadonlyArray<string>) =>
	Effect.flatMap(Prunable, (prunable) =>
		prunable.deleteEvents(ids).pipe(
			Effect.flip,
			Effect.map((error) =>
				error._tag === "EventDeletionRefused"
					? error.refused.map((r) => `${r.id}:${r.reason}`).sort()
					: [`unexpected ${error._tag}`]
			)
		)
	)

export const describeDeleteContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: deleteEvents`, () => {
		// Deletion's rules read sync state: a pending event refuses.
		const unable = !subject.capabilities.prunable || !subject.capabilities.syncQueue

		it.effect.skipIf(unable)("deletes synced and local-only leaves; the rest reads as before", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const status = yield* SyncStatus
				const prunable = yield* Prunable
				const { network, item, fix1, fix2, draft } = yield* seed
				yield* syncedBelowWatermark([network, item, fix1, fix2])
				const itemBefore = yield* store.getById(item)

				expect(yield* prunable.deleteEvents([fix1, draft])).toBe(2)

				expect(yield* idsOf("Fix", network)).toEqual([fix2])
				expect(yield* idsOf("Draft", network)).toEqual([])
				expect(
					yield* store.getById(fix1).pipe(
						Effect.flip,
						Effect.map((e) => e._tag)
					)
				).toBe("EventNotFoundError")
				const itemAfter = yield* store.getById(item)
				expect(itemAfter.id).toBe(itemBefore.id)
				expect(itemAfter.ancestors).toEqual(itemBefore.ancestors)
				const stats = yield* status.syncProgress()
				expect(stats.find((s) => s.tag === "Draft")?.localOnly ?? 0).toBe(0)
				expect(
					(stats.find((s) => s.tag === "Fix")?.uploaded ?? 0) +
						(stats.find((s) => s.tag === "Fix")?.received ?? 0)
				).toBe(1)

				// A retry is a no-op; unknown ids are ignored.
				expect(yield* prunable.deleteEvents([fix1, draft, "bunknown"])).toBe(0)
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		// A cache in front of the store must not serve what was deleted (B11).
		it.effect.skipIf(unable)("getById after delete fails with EventNotFoundError (B11)", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const prunable = yield* Prunable
				const { network, item, fix1, fix2 } = yield* seed
				yield* syncedBelowWatermark([network, item, fix1, fix2])
				expect(String((yield* store.getById(fix1)).id)).toBe(String(fix1)) // now cached
				expect(yield* prunable.deleteEvents([fix1])).toBe(1)
				expect(
					yield* store.getById(fix1).pipe(
						Effect.flip,
						Effect.map((e) => e._tag)
					)
				).toBe("EventNotFoundError")
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)("refuses a pending event and deletes nothing", () =>
			Effect.gen(function* () {
				const { network, fix1, draft } = yield* seed

				expect(yield* refusalOf([fix1, draft])).toEqual([`${fix1}:PENDING`])
				expect(yield* idsOf("Fix", network)).toContain(fix1)
				expect(yield* idsOf("Draft", network)).toEqual([draft])
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)("refuses an event with a stored descendant, unless the descendant goes too", () =>
			Effect.gen(function* () {
				const prunable = yield* Prunable
				const { network, item, fix1, fix2, draft } = yield* seed
				yield* syncedBelowWatermark([network, item, fix1, fix2])

				expect(yield* refusalOf([item])).toEqual([`${item}:HAS_DESCENDANTS`])
				// Transitive: the network's item and fixes (and the item's draft) stay.
				expect(yield* refusalOf([network, fix1])).toEqual([`${network}:HAS_DESCENDANTS`])
				expect(yield* idsOf("Fix", network)).toEqual([fix1, fix2].sort())

				expect(yield* prunable.deleteEvents([item, draft])).toBe(2)
				expect(yield* idsOf("Item", network)).toEqual([])
				expect(yield* idsOf("Draft", network)).toEqual([])
				expect(yield* idsOf("Fix", network)).toEqual([fix1, fix2].sort())
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)("without the local-only option, an unsynced draft is pending", () =>
			Effect.gen(function* () {
				const { draft } = yield* seed
				expect(yield* refusalOf([draft])).toEqual([`${draft}:PENDING`])
			}).pipe(Effect.provide(subject.layer(deleteRegistry, {})))
		)
	
		it.effect.skipIf(unable)("refuses a negating event while its target stays (NEGATES_HELD), and deletes nothing", () =>
			Effect.gen(function* () {
				const { network, fix1, fix2, retraction } = yield* seedRetracted

				expect(yield* refusalOf([retraction])).toEqual([`${retraction}:NEGATES_HELD`])
				// With another deletable event in the call: the whole call refuses.
				expect(yield* refusalOf([retraction, fix2])).toEqual([`${retraction}:NEGATES_HELD`])
				expect(yield* retractions).toEqual([retraction])
				expect(yield* idsOf("Fix", network)).toContain(fix1)
				expect(yield* idsOf("Fix", network)).toContain(fix2)
			}).pipe(Effect.provide(subject.layer(deleteRegistry, { ...LOCAL_ONLY, ...NEGATING })))
		)

		it.effect.skipIf(unable)("deletes a negating event together with its target", () =>
			Effect.gen(function* () {
				const prunable = yield* Prunable
				const { network, fix1, fix2, retraction } = yield* seedRetracted

				expect(yield* prunable.deleteEvents([retraction, fix1])).toBe(2)
				expect(yield* retractions).toEqual([])
				expect(yield* idsOf("Fix", network)).toEqual([fix2])
			}).pipe(Effect.provide(subject.layer(deleteRegistry, { ...LOCAL_ONLY, ...NEGATING })))
		)

		it.effect.skipIf(unable)("without negatingTags, a retraction goes alone", () =>
			Effect.gen(function* () {
				const prunable = yield* Prunable
				const { retraction } = yield* seedRetracted
				expect(yield* prunable.deleteEvents([retraction])).toBe(1)
				expect(yield* retractions).toEqual([])
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)(
			"on a device store, refuses a synced event above the hub's backup-safe watermark (ABOVE_BACKUP_WATERMARK), deletes it below, and offers it again after a restore",
			() =>
				Effect.gen(function* () {
					const watermarks = yield* Effect.serviceOption(SyncWatermark)
					// Not a device store (Postgres): it records no watermark.
					if (Option.isNone(watermarks)) return
					const watermark = watermarks.value
					const queue = yield* SyncQueue
					const prunable = yield* Prunable
					const { network, item, fix1, fix2 } = yield* seed
					yield* queue.recordSyncOutcome([network, item], { _tag: "Synced", token: { position: hubAt(2) } })
					yield* queue.recordSyncOutcome([fix1], { _tag: "Synced", token: { position: hubAt(3) } })
					// No token: never known to be below.
					yield* queue.recordSyncOutcome([fix2], { _tag: "Synced" })

					// No watermark yet: every synced event stays.
					expect(yield* refusalOf([fix1])).toEqual([`${fix1}:ABOVE_BACKUP_WATERMARK`])
					expect(yield* watermark.recordWatermark({ hubInstance: "hub-1", backupSafe: hubAt(2) })).toBe(0)
					expect(yield* refusalOf([fix1, fix2])).toEqual(
						[`${fix1}:ABOVE_BACKUP_WATERMARK`, `${fix2}:ABOVE_BACKUP_WATERMARK`].sort()
					)
					// A lower watermark from the same hub never moves it back.
					expect(yield* watermark.recordWatermark({ hubInstance: "hub-1", backupSafe: hubAt(1) })).toBe(0)
					expect(yield* watermark.watermark()).toEqual(Option.some({ hubInstance: "hub-1", backupSafe: hubAt(2) }))
					expect(yield* watermark.recordWatermark({ hubInstance: "hub-1", backupSafe: hubAt(3) })).toBe(0)
					expect(yield* prunable.deleteEvents([fix1])).toBe(1)

					// A restore (a new instance): fix2 (no token) is pending again;
					// network and item stay below every watermark.
					expect(yield* watermark.recordWatermark({ hubInstance: "hub-2", backupSafe: hubAt(0) })).toBe(1)
					expect(yield* refusalOf([fix2])).toEqual([`${fix2}:PENDING`])
					expect(yield* refusalOf([network])).toEqual([`${network}:HAS_DESCENDANTS`])
					expect((yield* queue.getPendingChains("device-1")).flatMap((c) => c.events.map((e) => String(e.id)))).toEqual([
						String(fix2),
					])
				}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(!subject.capabilities.prunable)("a negating tag the registry lacks is a defect at layer build", () =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					Effect.scoped(Layer.build(subject.layer(deleteRegistry, { negatingTags: ["Nope"] })))
				)
				expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
			})
		)
	})
