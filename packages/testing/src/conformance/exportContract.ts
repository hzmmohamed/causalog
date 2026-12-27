/**
 * Export and import (BK01, `docs/architecture/operations.md` §1), the same on every store: what one store
 * exports, a fresh store of the same kind imports, and then holds the same events in the same order, each
 * in the same stored form, with the same payload revision (`rev`, outside the id) and so the same decoded
 * payload, and each event authored on the exporting store keeps its sync state: pending, uploaded (still
 * protected from deletion until the hub's watermark covers it, and offered again after a hub restore),
 * refused or quarantined with its reason. A store that holds events
 * of tags its registry does not declare refuses the export, since no read delivers them. The criteria tests
 * of #229 cross from the memory store to each other store; this is each store with itself, over a revised
 * payload, which the library fixture has none of.
 */
import { describe, expect, it } from "@effect/vitest"
import { Context as Ctx, DateTime, Effect, Layer, Option, Schema as S, Stream } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain, Export, Import, Prunable, sequencePosition } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox, SyncQueue, SyncStatus, SyncWatermark, toWireEventId } from "../internal/coreSource.js"

import type { Context } from "effect"
import type { ConformanceStore } from "./store.js"

/** `Measured` gained a unit at revision 1; an event recorded before it reads as Celsius. */
const registry = Registry.define({
	Test: {
		Measured: { payload: { celsius: S.Number }, oneFactPer: ["celsius"] },
		Noted: { payload: { text: S.String }, backlinks: { measured: "Measured" }, oneFactPer: ["text", "measured"] },
	},
}).revisePayload("Measured", {
	payload: S.Struct({ celsius: S.Number, unit: S.String }),
	upcast: (old) => ({ ...old, unit: "C" }),
})

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

/** A `Measured` as a build before revision 1 stored it: no `rev`. */
const before = (() => {
	const payload = { celsius: 20 }
	const id = toWireEventId(hashEvent({ tag: "Measured", payload, occurredAt: at, backlinks: {} }))
	return { id, tag: "Measured", payload, backlinks: {}, occurredAt: at, persistedAt: at }
})()

const everything = Model.kit(registry).Filter.tag(["Measured", "Noted"])

/** Every event the store holds, as stored, in its read's order. */
const stored = Effect.flatMap(EventStore, (store) =>
	Effect.flatMap(store.query(everything, { decode: false }), Stream.runCollect)
).pipe(
	Effect.map((nodes) =>
		Array.from(nodes, (node) => ({
			id: String(node.id),
			tag: node.tag,
			payload: node.encodedPayload,
			parents: node.parents,
			occurredAt: DateTime.formatIso(node.occurredAt),
			rev: node.rev ?? 0,
		}))
	)
)

/** Every event the store holds, decoded (revised payloads upcast by their recorded `rev`). */
const decoded = Effect.flatMap(EventStore, (store) =>
	Effect.flatMap(store.query(everything), Stream.runCollect)
).pipe(Effect.map((events) => Array.from(events, (event) => ({ tag: event.tag, payload: event.payload as unknown }))))

export const describeExportContract = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncInbox)(`${subject.name}: export and import`, () => {
		it.effect("export, wipe, import: the same events in the same order, each with its payload revision", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const source = yield* Layer.build(Layer.fresh(subject.layer(registry)))
					yield* Effect.gen(function* () {
						yield* (yield* SyncInbox).insertReplicatedEvent(before)
						const store = yield* EventStore
						yield* store.append(
							DraftEventChain.make(registry)
								.add("measured", { tag: "Measured", payload: { celsius: 70, unit: "F" }, backlinks: {} })
								.add("note", (ctx) => ({ tag: "Noted", payload: { text: "warm" }, backlinks: { measured: ctx.refs.measured } }))
						)
					}).pipe(Effect.provide(source))
					const expected = yield* Effect.provide(stored, source)
					expect(expected.map(({ tag, rev }) => [tag, rev])).toEqual([
						["Measured", 0],
						["Measured", 1],
						["Noted", 0],
					])

					const backup = Export.toMemory()
					const exported = yield* Export.run(source as Context.Context<EventStore>, { to: backup.to })
					expect(exported.events).toBe(3)
					const lines = [...backup.segments.values()].join("").split("\n").filter((line) => line.length > 0)
					expect(lines.map((line) => (JSON.parse(line) as { readonly rev?: unknown }).rev)).toEqual([
						undefined,
						1,
						0,
						undefined,
					])

					const target = yield* Layer.build(Layer.fresh(subject.layer(registry)))
					const imported = yield* Import.run(target as Context.Context<SyncInbox>, {
						from: Import.fromMemory(backup.segments),
					})
					expect(imported).toMatchObject({ segments: 1, events: 3 })
					expect(yield* Effect.provide(stored, target)).toEqual(expected)
					expect(yield* Effect.provide(decoded, target)).toEqual([
						{ tag: "Measured", payload: { celsius: 20, unit: "C" } },
						{ tag: "Measured", payload: { celsius: 70, unit: "F" } },
						{ tag: "Noted", payload: { text: "warm" } },
					])
					expect(yield* Effect.provide(decoded, target)).toEqual(yield* Effect.provide(decoded, source))
				})
			)
		)

		it.effect("an import over events the store holds already stores each once", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const source = yield* Layer.build(Layer.fresh(subject.layer(registry)))
					yield* Effect.flatMap(SyncInbox, (inbox) => inbox.insertReplicatedEvent(before)).pipe(Effect.provide(source))
					const backup = Export.toMemory()
					yield* Export.run(source as Context.Context<EventStore>, { to: backup.to })
					const target = yield* Layer.build(Layer.fresh(subject.layer(registry)))
					const from = Import.fromMemory(backup.segments)
					yield* Import.run(target as Context.Context<SyncInbox>, { from })
					yield* Import.run(target as Context.Context<SyncInbox>, { from })
					expect(yield* Effect.provide(stored, target)).toEqual(yield* Effect.provide(stored, source))
				})
			)
		)

		it.effect("an export refuses while the store holds events of a tag its registry does not declare", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const source = yield* Layer.build(Layer.fresh(subject.layer(registry)))
					// Written by a newer build: stored encoded, delivered by no read (evolution.md §2 rule 2).
					const payload = { shelf: "B" }
					const id = toWireEventId(hashEvent({ tag: "ShelfMoved", payload, occurredAt: at, backlinks: {} }))
					yield* Effect.gen(function* () {
						yield* (yield* SyncInbox).insertReplicatedEvent(before)
						yield* (yield* SyncInbox).insertReplicatedEvent({
							id,
							tag: "ShelfMoved",
							payload,
							backlinks: {},
							occurredAt: at,
							persistedAt: at,
						})
					}).pipe(Effect.provide(source))
					const backup = Export.toMemory()
					const refused = yield* Effect.flip(Export.run(source as Context.Context<EventStore>, { to: backup.to }))
					expect(refused).toMatchObject({ _tag: "UnknownTagsHeld", tags: [{ tag: "ShelfMoved", count: 1 }] })
					expect(backup.segments.size).toBe(0)
				})
			)
		)

		it.effect.skipIf(!subject.capabilities.syncQueue)(
			"an event the store still has to send is pending after export, wipe, import; a received one is not",
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const pendingOf = Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("conformance")).pipe(
							Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => String(event.id))).sort())
						)
						const source = yield* Layer.build(Layer.fresh(subject.layer(registry)))
						const appended = yield* Effect.gen(function* () {
							yield* (yield* SyncInbox).insertReplicatedEvent(before)
							return yield* (yield* EventStore).append(
								DraftEventChain.make(registry)
									.add("measured", { tag: "Measured", payload: { celsius: 70, unit: "F" }, backlinks: {} })
									.add("note", (ctx) => ({ tag: "Noted", payload: { text: "warm" }, backlinks: { measured: ctx.refs.measured } }))
							)
						}).pipe(Effect.provide(source))
						const pending = [String(appended.ids.measured), String(appended.ids.note)].sort()
						expect(yield* Effect.provide(pendingOf, source)).toEqual(pending)

						const backup = Export.toMemory()
						expect((yield* Export.run(source as Context.Context<EventStore>, { to: backup.to })).pending).toBe(2)
						const target = yield* Layer.build(Layer.fresh(subject.layer(registry)))
						const imported = yield* Import.run(target as Context.Context<SyncInbox>, {
							from: Import.fromMemory(backup.segments),
						})
						expect(imported).toEqual({ segments: 1, events: 3, pending: 2 })
						expect(yield* Effect.provide(pendingOf, target)).toEqual(pending)
					})
				)
		)

		/** One `Measured` of `celsius`, appended: its id. */
		const measured = (celsius: number) =>
			Effect.flatMap(EventStore, (store) =>
				store.append(
					DraftEventChain.make(registry).add("measured", {
						tag: "Measured",
						payload: { celsius, unit: "C" },
						backlinks: {},
					})
				)
			).pipe(Effect.map((result) => String(result.ids.measured)))

		it.effect.skipIf(!subject.capabilities.syncQueue || !subject.capabilities.syncStatus)(
			"sync progress is the same after export, wipe, import: uploaded, flagged, refused and quarantined, with their reasons",
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const source = yield* Layer.build(Layer.fresh(subject.layer(registry)))
						yield* Effect.gen(function* () {
							yield* (yield* SyncInbox).insertReplicatedEvent(before)
							const queue = yield* SyncQueue
							const [uploaded, flagged, refused, quarantined] = [
								yield* measured(1),
								yield* measured(2),
								yield* measured(3),
								yield* measured(4),
							]
							yield* measured(5) // pending
							yield* queue.recordSyncOutcome([uploaded!], { _tag: "Synced" })
							yield* queue.recordSyncOutcome([flagged!], { _tag: "Synced", flag: "older than last sync" })
							yield* queue.recordSyncOutcome([refused!], { _tag: "Refused", reason: "not yours" })
							yield* queue.recordSyncOutcome([quarantined!], { _tag: "Quarantined", reason: "held for review" })
						}).pipe(Effect.provide(source))
						const progress = Effect.flatMap(SyncStatus, (status) => status.syncProgress())
						const expected = yield* Effect.provide(progress, source)
						const measuredRow = expected.find((row) => row.tag === "Measured")
						expect(measuredRow).toMatchObject({ refused: 1, quarantined: 1, pending: 1 })
						expect(measuredRow?.reasons).toEqual([
							{ outcome: "Flagged", reason: "older than last sync", count: 1 },
							{ outcome: "Quarantined", reason: "held for review", count: 1 },
							{ outcome: "Refused", reason: "not yours", count: 1 },
						])

						const backup = Export.toMemory()
						yield* Export.run(source as Context.Context<EventStore>, { to: backup.to })
						const target = yield* Layer.build(Layer.fresh(subject.layer(registry)))
						yield* Import.run(target as Context.Context<SyncInbox>, { from: Import.fromMemory(backup.segments) })
						expect(yield* Effect.provide(progress, target)).toEqual(expected)
					})
				)
		)

		it.effect.skipIf(!subject.capabilities.syncQueue || !subject.capabilities.prunable)(
			"an uploaded event not yet backed up stays undeletable after export, wipe, import, and a hub restore offers it again",
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const built = yield* Layer.build(Layer.fresh(subject.layer(registry)))
						// A device store records the hub's backup-safe watermark (T51); one that does not has no B-13 to keep.
						const source = built as unknown as Context.Context<EventStore | SyncQueue | SyncWatermark | Prunable>
						if (Option.isNone(Ctx.getOption(source, SyncWatermark))) return
						const hubOne = { hubInstance: "hub-1", backupSafe: sequencePosition(0) }
						const id = yield* Effect.gen(function* () {
							const id = yield* measured(1)
							// Acknowledged, with no hub position: above every watermark.
							yield* (yield* SyncQueue).recordSyncOutcome([id], { _tag: "Synced" })
							yield* (yield* SyncWatermark).recordWatermark(hubOne)
							return id
						}).pipe(Effect.provide(source))
						const deletion = Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents([id])).pipe(
							Effect.flip,
							Effect.map((e) => (e._tag === "EventDeletionRefused" ? e.refused.map((r) => r.reason) : [e._tag]))
						)
						expect(yield* Effect.provide(deletion, source)).toEqual(["ABOVE_BACKUP_WATERMARK"])

						const backup = Export.toMemory()
						yield* Export.run(source as Context.Context<EventStore>, { to: backup.to })
						const imported = yield* Layer.build(Layer.fresh(subject.layer(registry)))
						yield* Import.run(imported as Context.Context<SyncInbox>, { from: Import.fromMemory(backup.segments) })
						const target = imported as unknown as Context.Context<EventStore | SyncQueue | SyncWatermark | Prunable>
						yield* Effect.flatMap(SyncWatermark, (w) => w.recordWatermark(hubOne)).pipe(Effect.provide(target))
						// Still not backed up: it cannot be deleted.
						expect(yield* Effect.provide(deletion, target)).toEqual(["ABOVE_BACKUP_WATERMARK"])
						// The hub restored under a new instance: the device offers it again.
						const reoffered = yield* Effect.flatMap(SyncWatermark, (w) =>
							w.recordWatermark({ hubInstance: "hub-2", backupSafe: sequencePosition(0) })
						).pipe(Effect.provide(target))
						expect(reoffered).toBe(1)
						const pending = yield* Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("conformance")).pipe(
							Effect.provide(target)
						)
						expect(pending.flatMap((chain) => chain.events.map((event) => String(event.id)))).toEqual([id])
					})
				)
		)
	})
