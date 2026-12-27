/**
 * Evolution rule 2 (`docs/architecture/evolution.md` §2): a store keeps
 * what it cannot decode. A replicated event of a tag the registry does not
 * know, or whose recorded `rev` is newer than the registry knows, is checked
 * as far as the registry can check it (canonical form, the re-hash, parents
 * held), stored encoded, skipped by reads of known tags, reported to a read
 * that names it, served as stored, and decoded once the registry learns it.
 * Rule 3: a payload member its schema does not declare makes it undecodable.
 */
import { EventStore, Model, Registry } from "causalog"
import { EventStoreReader, makeLineageEventFilter, StoredPayloadUndecodable } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox, toWireEventId } from "../internal/coreSource.js"
import type { EventId } from "causalog"
import type { LineageEventFilter, SealedEventRegistry, UndecodableEvent } from "causalog/store"
import type { EncodedEventNode } from "causalog/store/authoring"
import type { FetchEventResponse } from "../internal/coreSource.js"
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Schema as S, Stream } from "effect"

import type { Capability } from "./capabilities.js"
import type { ConformanceStore } from "./store.js"

const Named = S.Struct({ name: S.String })

/** The registry of the store under test: it knows Root and Child, not Later. */
const narrow = Registry.define({
	Test: {
		Root: { payload: Named.fields, oneFactPer: ["name"] },
		Child: { payload: Named.fields, backlinks: { root: "Root" }, oneFactPer: ["root"] },
	},
})

/** The registry after the app updates: it has learned Later. */
const wider = Registry.define({
	Test: {
		Root: { payload: Named.fields, oneFactPer: ["name"] },
		Child: { payload: Named.fields, backlinks: { root: "Root" }, oneFactPer: ["root"] },
		Later: { payload: Named.fields, backlinks: { root: "Root" }, oneFactPer: ["root"] },
	},
})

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

const root = remoteEvent("Root", { name: "r" }, {})
/** Of a tag `narrow` does not know. */
const later = remoteEvent("Later", { name: "l" }, { root: root.id })
/** A known tag backlinking the unknown one: a newer registry may allow it. */
const childOfLater = remoteEvent("Child", { name: "c" }, { root: later.id })
/** A known tag at a payload revision newer than `narrow` knows. */
const newerRoot = remoteEvent("Root", { name: "n", area: "north" }, {}, 3)

/**
 * A read filter naming a tag the registry may not declare. Typed by the
 * registry's every tag: a literal tag it lacks has no type of its own.
 */
const byTag = (registry: SealedEventRegistry, tag: string): LineageEventFilter<SealedEventRegistry, string> =>
	makeLineageEventFilter(registry, tag as never)

const known = Model.kit(narrow).Filter.tag(["Root", "Child"])

/** What a read's exit died with: the undecodable reason, or what else it was. */
const undecodableReason = (exit: Exit.Exit<unknown, unknown>) => {
	if (Exit.isSuccess(exit)) return "Success"
	const defect = Cause.squash(exit.cause)
	return defect instanceof StoredPayloadUndecodable ? defect.detail.split(" ")[0] : String(defect)
}

/** A stored form, sent on as `FetchEvent` sends it. */
const asSent = (node: EncodedEventNode): FetchEventResponse => ({
	id: toWireEventId(node.id),
	tag: node.tag,
	payload: node.encodedPayload,
	backlinks: node.parents as Record<string, EventId>,
	occurredAt: node.occurredAt,
	persistedAt: node.stored.persistedAt,
	...(node.rev === undefined ? {} : { rev: node.rev }),
})

type Services = EventStore | EventStoreReader | Capability

export const describeUnknownTagContract = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncInbox)(`${subject.name}: unknown tags and newer revisions kept (EV02)`, () => {
		const on = (registry: SealedEventRegistry) => <A, E>(self: Effect.Effect<A, E, Services>) =>
			self.pipe(
				Effect.provideServiceEffect(EventStoreReader, EventStore),
				Effect.provide(subject.layer(registry))
			)

		/** Each read of `later` on a store of `narrow` that holds it. */
		const readsOfLater = Effect.gen(function* () {
			const store = yield* EventStore
			const reports: Array<UndecodableEvent> = []
			const knownRead = yield* store.query(known).pipe(Effect.flatMap(Stream.runCollect))
			const named = yield* store
				.query(byTag(narrow, "Later"), { onUndecodable: (e) => Effect.sync(() => void reports.push(e)) })
				.pipe(Effect.flatMap(Stream.runCollect))
			const encoded = yield* store
				.query(byTag(narrow, "Later"), { decode: false })
				.pipe(Effect.flatMap(Stream.runCollect))
			const byId = yield* store.getById(later.id).pipe(Effect.exit)
			return {
				knownRead: Array.from(knownRead).map((e) => e.id),
				named: Array.from(named).map((e) => e.id),
				reports: reports.map((r) => [r.eventId, r.reason]),
				encoded: Array.from(encoded).map(asSent),
				byId: undecodableReason(byId),
			}
		})

		it.effect("stores an event of an unknown tag; reads of known tags skip it, a read naming it reports it once", () =>
			on(narrow)(
				Effect.gen(function* () {
					const inbox = yield* SyncInbox
					yield* inbox.insertReplicatedEvent(root)
					yield* inbox.insertReplicatedEvent(later)
					// Held already: a no-op, as for any event.
					yield* inbox.insertReplicatedEvent(later)
					const reads = yield* readsOfLater
					expect(reads).toMatchObject({
						knownRead: [root.id],
						named: [],
						reports: [[later.id, "UNKNOWN_TAG"]],
						byId: "UNKNOWN_TAG",
					})
					// Read as stored, it is what was sent: it can be passed on.
					expect(reads.encoded).toHaveLength(1)
					expect(reads.encoded[0]).toMatchObject({
						id: later.id,
						tag: "Later",
						payload: later.payload,
						backlinks: later.backlinks,
					})
					expect(DateTime.toEpochMillis(reads.encoded[0]!.occurredAt)).toBe(DateTime.toEpochMillis(at))
				})
			)
		)

		it.effect("checks an unknown-tag event as far as it can: the re-hash and its parents", () =>
			on(narrow)(
				Effect.gen(function* () {
					const inbox = yield* SyncInbox
					const tampered = yield* inbox
						.insertReplicatedEvent({ ...later, payload: { name: "tampered" } })
						.pipe(Effect.flip)
					const orphan = yield* inbox.insertReplicatedEvent(later).pipe(Effect.flip)
					expect([tampered._tag, orphan]).toMatchObject([
						"ContentAddressMismatched",
						{ _tag: "CausalParentMissing", id: root.id },
					])
				})
			)
		)

		it.effect("a known event may backlink an unknown-tag parent: held, the parent in its closure, and it decodes", () =>
			on(narrow)(
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					yield* inbox.insertReplicatedEvent(root)
					yield* inbox.insertReplicatedEvent(later)
					yield* inbox.insertReplicatedEvent(childOfLater)
					const child = yield* store.getById(childOfLater.id)
					expect({
						payload: child.payload,
						ancestors: [...child.ancestors].sort(),
					}).toEqual({ payload: { name: "c" }, ancestors: [later.id, root.id].sort() })
				})
			)
		)

		it.effect("stores an event of a newer rev; a read reports it once (NEWER_REVISION) and serves it with its rev", () =>
			on(narrow)(
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					yield* inbox.insertReplicatedEvent(root)
					yield* inbox.insertReplicatedEvent(newerRoot)
					const reports: Array<UndecodableEvent> = []
					const read = yield* store
						.query(byTag(narrow, "Root"), { onUndecodable: (e) => Effect.sync(() => void reports.push(e)) })
						.pipe(Effect.flatMap(Stream.runCollect))
					const encoded = yield* store
						.query(byTag(narrow, "Root"), { decode: false })
						.pipe(Effect.flatMap(Stream.runCollect))
					const byId = yield* store.getById(newerRoot.id).pipe(Effect.exit)
					expect({
						read: Array.from(read).map((e) => e.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
						encoded: Array.from(encoded).map((node) => [node.id, node.encodedPayload, node.rev]),
						byId: undecodableReason(byId),
					}).toEqual({
						read: [root.id],
						reports: [[newerRoot.id, "NEWER_REVISION"]],
						encoded: [
							[root.id, root.payload, undefined],
							[newerRoot.id, newerRoot.payload, 3],
						],
						byId: "NEWER_REVISION",
					})
				})
			)
		)

		// Rule 3: no "ignore unknown fields" mode. A payload with a member its
		// schema lacks is undecodable (PAYLOAD), never read with the member dropped.
		it.effect("a payload with a member its schema does not declare is reported (PAYLOAD), not read without it", () =>
			on(narrow)(
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const excess = remoteEvent("Root", { name: "x", area: "north" }, {})
					yield* inbox.insertReplicatedEvent(excess)
					const reports: Array<UndecodableEvent> = []
					const read = yield* store
						.query(byTag(narrow, "Root"), { onUndecodable: (e) => Effect.sync(() => void reports.push(e)) })
						.pipe(Effect.flatMap(Stream.runCollect))
					expect({
						read: read.length,
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: 0, reports: [[excess.id, "PAYLOAD"]] })
				})
			)
		)

		it.effect("passed on as stored, it decodes on a store whose registry knows the tag", () =>
			Effect.gen(function* () {
				const sent = yield* on(narrow)(
					Effect.gen(function* () {
						const inbox = yield* SyncInbox
						yield* inbox.insertReplicatedEvent(root)
						yield* inbox.insertReplicatedEvent(later)
						return (yield* readsOfLater).encoded
					})
				)
				const decoded = yield* on(wider)(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						yield* inbox.insertReplicatedEvent(root)
						for (const event of sent) yield* inbox.insertReplicatedEvent(event)
						return yield* store.getById(later.id)
					})
				)
				expect({ tag: decoded.tag, payload: decoded.payload }).toEqual({ tag: "Later", payload: { name: "l" } })
			})
		)

		const reopen = subject.reopen
		it.effect.skipIf(reopen === undefined)(
			"over the same data, it decodes once the registry learns the tag",
			() =>
				Effect.gen(function* () {
					const open = reopen!()
					const store = (registry: SealedEventRegistry) => <A, E>(self: Effect.Effect<A, E, Services>) =>
						self.pipe(Effect.provideServiceEffect(EventStoreReader, EventStore), Effect.provide(open(registry)))
					yield* store(narrow)(
						Effect.gen(function* () {
							const inbox = yield* SyncInbox
							yield* inbox.insertReplicatedEvent(root)
							yield* inbox.insertReplicatedEvent(later)
						})
					)
					const read = yield* store(wider)(
						Effect.gen(function* () {
							const reader = yield* EventStore
							const byId = yield* reader.getById(later.id)
							const all = yield* reader
								.query(Model.kit(wider).Filter.tag(["Root", "Later"]))
								.pipe(Effect.flatMap(Stream.runCollect))
							return { byId: byId.payload, all: Array.from(all).map((e) => e.id) }
						})
					)
					expect(read).toEqual({ byId: { name: "l" }, all: [root.id, later.id] })
				}).pipe(Effect.scoped)
		)
	})
