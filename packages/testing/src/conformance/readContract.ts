/**
 * What a read returns: parents before children whatever the clocks say;
 * payloads decoded through the registry, `revisePayload` upcasts included
 * (contract rule 4, B10); a stored row that does not decode reported to a
 * caller that asks and skipped, the same way on every store (B20).
 */
import { describe, expect, it } from "./vitest.js"
import { Cause, Context, DateTime, Effect, Exit, Layer, Option, Schema as S, Stream } from "effect"

import { EventStore, Model, Registry, Rewrite } from "causalog"
import { DraftEventChain, makeLineageEventFilter, StoredPayloadUndecodable } from "causalog/store"
import { stored, SyncInbox } from "../internal/coreSource.js"
import type { AliasTable } from "causalog/store/authoring"
import type { UndecodableEvent } from "causalog/store"
import { BOOK, libraryRegistry, MARY } from "../libraryRegistry.js"
import { itSubscribing } from "./store.js"

import type { ConformanceStore } from "./store.js"

const { or } = Model.kit(libraryRegistry).Filter

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(ms)

/** A thing whose payload gained `area` after things were stored; old ones upcast. */
const revisedRegistry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})
	.revisePayload("Thing", {
		payload: { name: S.String, area: S.String },
		upcast: (old) => ({ ...old, area: "unknown" }),
	})

/** Notes in a project, by an optional author: a rewrite that drops the author gives the note a new id. */
const notesRegistry = Registry.define({
	Notes: {
		ProjectOpened: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		AuthorJoined: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		NoteWritten: {
			payload: { text: S.String },
			backlinks: { project: "ProjectOpened", by: Registry.optional("AuthorJoined") },
			oneFactPer: ["text"],
			authoring: "device",
		},
	},
})

/** Drops `by` from every note that has it. */
const dropAuthor = Rewrite.transform("DropNoteAuthor", {
	registry: notesRegistry,
	tags: ["NoteWritten"],
	map: (event) => {
		if (event.backlinks.by === undefined) return undefined
		const { by: _, ...rest } = event.backlinks
		return { backlinks: rest }
	},
})

export const describeReadContract = (subject: ConformanceStore) => {
	describeReadOrder(subject)
	describeStoredRows(subject)
	describeFindById(subject)
}

const describeFindById = (subject: ConformanceStore) =>
	describe(`${subject.name}: findById`, () => {
		it.effect("findById answers an absent id as none, a held one as some, and another tag fails as getById does", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const { ids } = yield* store.append(
					DraftEventChain.make(libraryRegistry)
						.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
						.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
				)

				expect(yield* store.findById("bafkreinotheld")).toEqual(Option.none())
				expect(yield* store.findById("bafkreinotheld", "BookAdded")).toEqual(Option.none())

				const found = Option.getOrThrow(yield* store.findById(ids.book))
				const got = yield* store.getById(ids.book)
				expect({ id: found.id, tag: found.tag, payload: found.payload }).toEqual({
					id: got.id,
					tag: got.tag,
					payload: got.payload,
				})
				expect(Option.getOrThrow(yield* store.findById(ids.member, "MemberRegistered")).payload).toEqual(MARY)

				const getFailure = yield* Effect.flip(store.getById(ids.book, "MemberRegistered"))
				expect(getFailure).toMatchObject({
					_tag: "EventTagMismatched",
					id: ids.book,
					expectedTag: "MemberRegistered",
					actualTag: "BookAdded",
				})
				expect(yield* Effect.flip(store.findById(ids.book, "MemberRegistered"))).toEqual(getFailure)
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		it.effect("findById answers an id a rewrite replaced with the event that replaced it, marked aliasOf", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const context = yield* Layer.build(subject.layer(notesRegistry))
					const store = Context.get(context, EventStore)
					// Ids of their own, so an alias a store kept from an earlier run (a fixture that empties only
					// the events table) names none of them.
					const project = `Bridge ${crypto.randomUUID()}`
					const { ids } = yield* store.append(
						DraftEventChain.make(notesRegistry)
							.add("project", { tag: "ProjectOpened", payload: { name: project }, backlinks: {} })
							.add("author", { tag: "AuthorJoined", payload: { name: "Ada" }, backlinks: {} })
							.add("n1", (ctx) => ({
								tag: "NoteWritten",
								payload: { text: "cables" },
								backlinks: { project: ctx.refs.project, by: ctx.refs.author },
							}))
							.add("n2", (ctx) => ({ tag: "NoteWritten", payload: { text: "piers" }, backlinks: { project: ctx.refs.project } }))
					)
					const plan = yield* Rewrite.plan(context, dropAuthor)
					// Every store's layer provides its alias table beside the store (`StoreCapabilities`), untyped here.
					yield* Rewrite.swap(context as unknown as Context.Context<AliasTable>, plan, { appliedAt: 1_000 })

					const replaced = Option.getOrThrow(yield* store.findById(ids.n1, "NoteWritten"))
					expect(replaced.id).toBe(plan.aliases.get(ids.n1))
					expect(replaced.aliasOf).toBe(ids.n1)
					const unchanged = Option.getOrThrow(yield* store.findById(ids.n2))
					expect(unchanged.id).toBe(ids.n2)
					expect(unchanged.aliasOf).toBeUndefined()
				})
			)
		)
	})

const describeReadOrder = (subject: ConformanceStore) =>
	describe(`${subject.name}: read order`, () => {
		it.effect("a read puts parents before children even when clocks disagree", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				// The roots' clock runs a minute ahead of the loan's.
				yield* store.append(
					DraftEventChain.make(libraryRegistry)
						.add("book", {
							tag: "BookAdded",
							payload: BOOK,
							backlinks: {},
							occurredAt: at(T0 + 60_000),
						})
						.add("member", {
							tag: "MemberRegistered",
							payload: MARY,
							backlinks: {},
							occurredAt: at(T0 + 60_000),
						})
						.add("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ctx.refs.book, member: ctx.refs.member },
							occurredAt: at(T0),
						}))
				)
				const events = yield* Stream.runCollect(
					store.query(
						or(
							makeLineageEventFilter(libraryRegistry, "BookLoaned"),
							makeLineageEventFilter(libraryRegistry, "BookAdded")
						)
					)
				)
				expect(Array.from(events).map((e) => e.tag)).toEqual(["BookAdded", "BookLoaned"])
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

	})

/** Rows written by another build, inserted as a replica receives them. */
const describeStoredRows = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncInbox)(`${subject.name}: stored rows`, () => {
		// Rule 4: every read decodes through the registry.
		it.effect(
			"a payload stored in an older shape is read upcast, by query and getById (B10)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const old = stored("Thing", { name: "kept" }, {})
					yield* inbox.insertReplicatedEvent(old)
					const events = yield* Stream.runCollect(store.query(makeLineageEventFilter(revisedRegistry, "Thing")))
					const byId = yield* store.getById(old.id)
					expect([...Array.from(events).map((e) => e.payload), byId.payload]).toEqual([
						{ name: "kept", area: "unknown" },
						{ name: "kept", area: "unknown" },
					])
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// One report per undecodable row, the read going on.
		it.effect(
			"a stored row whose payload does not decode is reported to a caller that asks, and skipped (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const bad = stored("Thing", { name: 42 }, {})
					const good = stored("Thing", { name: "fine", area: "here" }, {})
					yield* inbox.insertReplicatedEvent(bad)
					yield* inbox.insertReplicatedEvent(good)
					const reports: Array<UndecodableEvent> = []
					const events = yield* Stream.runCollect(
						store.query(makeLineageEventFilter(revisedRegistry, "Thing"), {
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
					)
					expect({
						read: Array.from(events).map((e) => e.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[bad.id, "PAYLOAD"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		itSubscribing(subject)(
			"subscribe reports a stored row that does not decode to a subscriber that asks, and skips it (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const bad = stored("Thing", { name: 42 }, {})
					const good = stored("Thing", { name: "fine", area: "here" }, {})
					yield* inbox.insertReplicatedEvent(bad)
					yield* inbox.insertReplicatedEvent(good)
					const reports: Array<UndecodableEvent> = []
					const delivered = yield* store
						.subscribe(makeLineageEventFilter(revisedRegistry, "Thing"), {
							until: good.id,
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
						.pipe(Effect.flatMap(Stream.runCollect), Effect.scoped)
					expect({
						read: Array.from(delivered).map((d) => d.event.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[bad.id, "PAYLOAD"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// `evolution.md` §2 rule 2: a row whose recorded revision is newer than
		// the registry knows is kept unread and reported, never decoded by shape.
		it.effect(
			"a stored row of a newer payload revision is reported as NEWER_REVISION, and skipped (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const newer = { ...stored("Thing", { name: "new", area: "x" }, {}), rev: 2 }
					const good = stored("Thing", { name: "fine", area: "here" }, {})
					yield* inbox.insertReplicatedEvent(newer)
					yield* inbox.insertReplicatedEvent(good)
					const reports: Array<UndecodableEvent> = []
					const events = yield* Stream.runCollect(
						store.query(makeLineageEventFilter(revisedRegistry, "Thing"), {
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
					)
					expect({
						read: Array.from(events).map((e) => e.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[newer.id, "NEWER_REVISION"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// Without a reporter the read cannot leave a hole: it dies, named.
		it.effect(
			"a read that does not ask, and getById, die with StoredPayloadUndecodable (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const bad = stored("Thing", { name: 42 }, {})
					yield* inbox.insertReplicatedEvent(bad)
					const read = yield* Stream.runCollect(store.query(makeLineageEventFilter(revisedRegistry, "Thing"))).pipe(Effect.exit)
					const byId = yield* store.getById(bad.id).pipe(Effect.exit)
					expect([defectOf(read), defectOf(byId)]).toEqual([
						"StoredPayloadUndecodable",
						"StoredPayloadUndecodable",
					])
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)
	})

/** The named defect an exit died with, or what else it was. */
const defectOf = (exit: Exit.Exit<unknown, unknown>) =>
	Exit.isFailure(exit)
		? Cause.squash(exit.cause) instanceof StoredPayloadUndecodable
			? "StoredPayloadUndecodable"
			: String(Cause.squash(exit.cause))
		: "Success"
