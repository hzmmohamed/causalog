/**
 * A backlink required of new events and absent on old ones
 * (`addBacklink(…, { required: "from-now" })`,
 * `docs/architecture/required-backlinks.md` §2 and §5, tests 7–10): every
 * store tells an old event from a malformed new one by its recorded `rev`.
 * Append refuses a chain without the key (`BacklinkMissing`) and writes
 * nothing; a replicated insert refuses an event at `rev ≥ requiredFrom`
 * without it, accepts an earlier one (or one without `rev`) either way, and
 * keeps one of a newer `rev` encoded until the registry learns the key.
 */
import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain, EventStoreReader } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox, toWireEventId } from "../internal/coreSource.js"
import type { EventId, EventIdBrand } from "causalog"
import type { SealedEventRegistry, UndecodableEvent } from "causalog/store"
import type { EncodedEventNode } from "causalog/store/authoring"
import type { FetchEventResponse } from "../internal/coreSource.js"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, Stream } from "effect"

import type { Capability } from "./capabilities.js"
import type { ConformanceStore } from "./store.js"

const Named = S.Struct({ name: S.String })

/** Before the zoom: an onboarding names its depot only (revision 0). */
const before = Registry.define({
	Org: {
		Depot: { payload: Named.fields, oneFactPer: ["name"] },
		Device: { payload: Named.fields, oneFactPer: ["name"] },
		Onboarded: { payload: Named.fields, backlinks: { depot: "Depot" }, oneFactPer: ["name"] },
	},
})

/** After: onboardings written from now on (revision 1) name their device too. */
const registry = before.addBacklink("Onboarded", { key: "device", target: "Device", required: "from-now" })

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

const remoteEvent = (
	tag: string,
	payload: unknown,
	backlinks: Record<string, EventId>,
	rev?: number
): FetchEventResponse => {
	const id = toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks }))
	return { id, tag, payload, backlinks, occurredAt: at, persistedAt: at, ...(rev === undefined ? {} : { rev }) }
}

const depot = remoteEvent("Depot", { name: "north" }, {})
const device = remoteEvent("Device", { name: "d-1" }, {})
/** Written before `rev` existed: an old event. */
const withoutRev = remoteEvent("Onboarded", { name: "ada" }, { depot: depot.id })
/** Written by a build at revision 0: an old event. */
const oldRev = remoteEvent("Onboarded", { name: "bo" }, { depot: depot.id }, 0)
/** Revision 0, carrying the key anyway (open question 3: accepted, read with it). */
const oldRevWithKey = remoteEvent("Onboarded", { name: "cy" }, { depot: depot.id, device: device.id }, 0)
/** Revision 1 without the key: a malformed new event. */
const newWithout = remoteEvent("Onboarded", { name: "di" }, { depot: depot.id }, 1)
/** Revision 1 with the key: a new event. */
const newWith = remoteEvent("Onboarded", { name: "ed" }, { depot: depot.id, device: device.id }, 1)

const onboardings = Model.kit(registry).Filter.tag("Onboarded")

type Services = EventStore | EventStoreReader | Capability

const asSent = (node: EncodedEventNode): FetchEventResponse => ({
	id: toWireEventId(node.id),
	tag: node.tag,
	payload: node.encodedPayload,
	backlinks: node.parents as Record<string, EventId>,
	occurredAt: node.occurredAt,
	persistedAt: node.stored.persistedAt,
	...(node.rev === undefined ? {} : { rev: node.rev }),
})

export const describeRequiredBacklinkContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: backlinks required from now on (AE13)`, () => {
		const on = (reg: SealedEventRegistry) => <A, E>(self: Effect.Effect<A, E, Services>) =>
			self.pipe(Effect.provideServiceEffect(EventStoreReader, EventStore), Effect.provide(subject.layer(reg)))
		const run = on(registry)

		const parts = DraftEventChain.make(registry)
			.add("depot", { tag: "Depot", payload: { name: "north" }, backlinks: {} })
			.add("device", { tag: "Device", payload: { name: "d-1" }, backlinks: {} })

		it.effect("append refuses an onboarding without the key (BacklinkMissing) and writes nothing", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const chain = parts.add("onboarded", (ctx) => ({
						tag: "Onboarded",
						payload: { name: "ada" },
						// An untyped writer: the types require `device`.
						backlinks: { depot: ctx.refs.depot } as never,
					}))
					const error = yield* store.append(chain as never).pipe(Effect.flip)
					expect(error).toMatchObject({
						_tag: "BacklinkMissing",
						eventTag: "Onboarded",
						backlinkKey: "device",
						rev: 1,
						requiredFrom: 1,
					})
					expect(yield* store.count(Model.kit(registry).Filter.tag(["Depot", "Device", "Onboarded"]))).toBe(0)
				})
			)
		)

		it.effect("append stores an onboarding with the key at rev = requiredFrom", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const { ids } = yield* store.append(
						parts.add("onboarded", (ctx) => ({
							tag: "Onboarded",
							payload: { name: "ada" },
							backlinks: { depot: ctx.refs.depot, device: ctx.refs.device },
						}))
					)
					const read = yield* store.getById(ids.onboarded as EventIdBrand<"Onboarded">)
					expect(read.backlinks.device).toBe(ids.device)
					const encoded = yield* store
						.query(onboardings, { decode: false })
						.pipe(Effect.flatMap(Stream.runCollect))
					expect(Array.from(encoded).map((e) => e.rev)).toEqual([1])
				})
			)
		)

		describe.skipIf(!subject.capabilities.syncInbox)("replicated insert", () => {
			it.effect("refuses rev = requiredFrom without the key (BacklinkMissing)", () =>
				run(
					Effect.gen(function* () {
						const inbox = yield* SyncInbox
						yield* inbox.insertReplicatedEvent(depot)
						const error = yield* inbox.insertReplicatedEvent(newWithout).pipe(Effect.flip)
						expect(error).toMatchObject({
							_tag: "BacklinkMissing",
							eventTag: "Onboarded",
							backlinkKey: "device",
							rev: 1,
							requiredFrom: 1,
						})
						const store = yield* EventStore
						expect(yield* store.count(onboardings)).toBe(0)
					})
				)
			)

			it.effect("accepts old events without the key (rev 0, no rev) and reads them with it absent", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						for (const event of [depot, device, withoutRev, oldRev, oldRevWithKey, newWith])
							yield* inbox.insertReplicatedEvent(event)
						const read = (id: EventId) =>
							store.getById(id as unknown as EventIdBrand<"Onboarded">).pipe(Effect.map((e) => e.backlinks))
						expect(yield* read(withoutRev.id)).toEqual({ depot: depot.id })
						expect(yield* read(oldRev.id)).toEqual({ depot: depot.id })
						expect(yield* read(oldRevWithKey.id)).toEqual({ depot: depot.id, device: device.id })
						expect(yield* read(newWith.id)).toEqual({ depot: depot.id, device: device.id })
					})
				)
			)

			it.effect("old and new onboardings both answer a query; tracesTo(device) finds only the new", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						for (const event of [depot, device, oldRev, newWith]) yield* inbox.insertReplicatedEvent(event)
						const ids = (filter: typeof onboardings) =>
							store.query(filter).pipe(
								Effect.flatMap(Stream.runCollect),
								Effect.map((events) => Array.from(events, (e) => e.id).sort())
							)
						expect(yield* ids(onboardings)).toEqual([oldRev.id, newWith.id].sort())
						// By closure (`anyRole`): Postgres's replicated insert writes no `backlink_paths` (B43), so a
						// `via` read would miss both there, a divergence older than this case.
						expect(
							yield* ids(onboardings.tracesTo(device.id as unknown as EventIdBrand<"Device">, { anyRole: "Device" }))
						).toEqual([newWith.id])
					})
				)
			)

			it.effect("a store at the earlier revision keeps a new event encoded; it decodes, with the key, once passed on", () =>
				Effect.gen(function* () {
					const sent = yield* on(before)(
						Effect.gen(function* () {
							const store = yield* EventStore
							const inbox = yield* SyncInbox
							for (const event of [depot, device, newWith]) yield* inbox.insertReplicatedEvent(event)
							const reports: Array<UndecodableEvent> = []
							const decoded = yield* store
								.query(Model.kit(before).Filter.tag("Onboarded"), {
									onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
								})
								.pipe(Effect.flatMap(Stream.runCollect))
							expect(Array.from(decoded)).toEqual([])
							expect(reports.map((r) => [r.eventId, r.reason])).toEqual([[newWith.id, "NEWER_REVISION"]])
							const encoded = yield* store
								.query(Model.kit(before).Filter.tag(["Depot", "Device", "Onboarded"]), { decode: false })
								.pipe(Effect.flatMap(Stream.runCollect))
							return Array.from(encoded, asSent)
						})
					)
					const parents = yield* run(
						Effect.gen(function* () {
							const store = yield* EventStore
							const inbox = yield* SyncInbox
							for (const event of sent) yield* inbox.insertReplicatedEvent(event)
							return (yield* store.getById(newWith.id as unknown as EventIdBrand<"Onboarded">)).backlinks
						})
					)
					expect(parents).toEqual({ depot: depot.id, device: device.id })
				})
			)
		})
	})
