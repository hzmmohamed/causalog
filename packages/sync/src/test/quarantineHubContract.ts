/**
 * The hub's quarantine end to end (SEC02, `docs/architecture/threat-model.md`
 * §3), on every store a hub runs on: an event a check quarantines is in no
 * read of the log (`query`, `count`, `getById`, `subscribe`, `readRange`) and
 * no sync fetch, and is in `Quarantine.list`; its descendants follow it, in
 * the submission and later; accepted, it joins the folds at its position of
 * acceptance; rejected, a rejection event names it and it never enters the
 * log.
 */
import { describe, expect, it } from "@effect/vitest"
import { Actor } from "causalog"
import { DateTime, Effect, Layer, Option, Result, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { BOOK, libraryDomains } from "../../../causalog/src/test/libraryFixture.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import * as Quarantine from "../hub/Quarantine.js"
import { SyncServer, layer as hubServer } from "../hub/SyncServer.js"

import type { HubStore } from "../hub/SyncServer.js"

/** The library's registry with the quarantine's events, as an application includes them. */
export const quarantineRegistry = Registry.define({ ...libraryDomains, Quarantine: Quarantine.events })

/** The test check: a member whose name starts "Suspect" is quarantined. */
const suspectMembers: Admission.Check<Actor.Value> = (event) =>
	Effect.succeed(
		event.tag === "MemberRegistered" && String((event.payload as { name?: unknown }).name).startsWith("Suspect")
			? Admission.quarantined("a suspect member")
			: undefined
	)

const courier = { actor: Actor.test(undefined, { principals: { account: "courier" } }) as Actor.Value }

interface WireEvent {
	readonly tag: string
	readonly payload: object
	readonly backlinks: Record<string, string>
	readonly at: DateTime.Utc
}

const wireEvent = (event: WireEvent) => ({
	id: toWireEventId(
		hashEvent({ tag: event.tag, payload: event.payload, occurredAt: event.at, backlinks: event.backlinks } as never)
	),
	tag: event.tag,
	payload: event.payload,
	backlinks: event.backlinks,
	occurredAt: DateTime.formatIso(event.at),
})

/** One chain of `events`, in order, as `origin` pushes it. */
const chainOf = (origin: string, ...events: ReadonlyArray<WireEvent>) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin,
		createdAt: DateTime.formatIso(events[0]!.at),
		events: events.map(wireEvent),
	})

const idOf = (event: WireEvent): string => String(wireEvent(event).id)

/** Pushes chains as the courier from `origin`: each chain's verdicts, or its whole-chain error tag. */
const push = (origin: string, ...chains: ReadonlyArray<ReturnType<typeof chainOf>>) =>
	Effect.map(
		Effect.flatMap(SyncServer, (server) => server.processBatch({ chains, origin }, courier)),
		(outcomes) =>
			outcomes.map((o) =>
				Result.isSuccess(o.result) ? o.result.success.verdicts.map((v) => v.verdict) : [o.result.failure._tag]
			)
	)

const members = makeLineageEventFilter(quarantineRegistry, "MemberRegistered")
const loans = makeLineageEventFilter(quarantineRegistry, "BookLoaned")

/** Whether the log holds the event `id`, by every read a hub's store has. */
const inLog = (id: string) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const byId = yield* store.getById(id).pipe(
			Effect.as(true),
			Effect.catchTag("EventNotFoundError", () => Effect.succeed(false))
		)
		const queried = yield* Effect.flatMap(store.query(members), Stream.runCollect).pipe(
			Effect.map((events) => Array.from(events).some((event) => String(event.id) === id))
		)
		const queriedLoans = yield* Effect.flatMap(store.query(loans), Stream.runCollect).pipe(
			Effect.map((events) => Array.from(events).some((event) => String(event.id) === id))
		)
		const sequenced = yield* Sequenced
		const head = yield* sequenced.head.current
		// A store without range reads (memory) has nothing to show here.
		const ranged =
			sequenced.readRange === undefined
				? "no range reads"
				: (yield* sequenced.readRange({ after: 0, upTo: head, limit: 1000 })).items.some(
						({ item }) => "id" in item && String(item.id) === id
					)
		const server = yield* SyncServer
		const fetched = yield* server.fetchEvent({ eventId: id as never }, courier).pipe(
			Effect.as(true),
			Effect.catchTag("EventNotFoundInRemoteError", () => Effect.succeed(false))
		)
		const paged = yield* server
			.fetchByFilter(
				{
					filters: [
						{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} },
						{ eventTag: "BookLoaned", payloadPredicate: true, tracesTo: {} },
					],
					limit: 1000,
				},
				courier
			)
			.pipe(Effect.map((page) => page.events.some((event) => String(event.id) === id)))
		return { byId, queried: queried || queriedLoans, ranged, fetched, paged }
	})

/** Where `inLog` found it: `held` in every read (a store without range reads aside), or in none. */
const where = (reads: Record<string, boolean | string>): "everywhere" | "nowhere" | string => {
	const found = Object.entries(reads).filter(([, v]) => v !== "no range reads")
	return found.every(([, v]) => v === true)
		? "everywhere"
		: found.every(([, v]) => v === false)
			? "nowhere"
			: JSON.stringify(reads)
}
const nowhere = "nowhere"
const everywhere = "everywhere"

/** The ids `subscribe`'s backlog delivers, up to and including `until` (an event in the log). */
const subscribed = (until: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = yield* EventStore
			const stream = yield* store.subscribe(members, { until })
			return Array.from(yield* Stream.runCollect(stream)).map((delivered) => String(delivered.event.id))
		})
	)

/** A book on the hub, appended there: the loans' other parent. */
const bookOnHub = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(quarantineRegistry).add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} } as never)
	)
	return String((ids as Record<string, string>)["book"])
})

export interface QuarantineHubContractOptions {
	/** A store layer over `registry`, on a fresh backing; called once per test. */
	readonly store: (registry: typeof quarantineRegistry) => Layer.Layer<HubStore, unknown>
}

export const quarantineHubContract = (name: string, options: QuarantineHubContractOptions): void => {
	const hub = () =>
		Layer.fresh(
			hubServer({
				admit: Admission.make(quarantineRegistry, {
					standing: () => Effect.succeed(Admission.everything),
					checks: [suspectMembers],
				}),
				receive: Receive.everything,
				backupSafe: BackupSafe.atHead,
				// The test clock starts at 1970: every event here is claimed decades ahead (ClockAhead has its own tests).
				clockAhead: false,
			})
		).pipe(Layer.provideMerge(options.store(quarantineRegistry)))

	describe(`${name}: the hub's quarantine (SEC02)`, () => {
		it.effect(
			"a quarantined event and its descendants are in no read, feed or fetch, and are listed with their reasons",
			() =>
				Effect.gen(function* () {
					const at = DateTime.makeUnsafe(Math.floor(Date.now() / 1000) * 1000)
					const book = yield* bookOnHub
					const suspect: WireEvent = { tag: "MemberRegistered", payload: { name: "Suspect Sam" }, backlinks: {}, at }
					const loan: WireEvent = {
						tag: "BookLoaned",
						payload: {},
						backlinks: { book, member: idOf(suspect) },
						at: DateTime.add(at, { seconds: 1 }),
					}
					const honest: WireEvent = { tag: "MemberRegistered", payload: { name: "Honest Hal" }, backlinks: {}, at }

					expect(yield* push("phone-q", chainOf("phone-q", suspect, loan), chainOf("phone-q", honest))).toEqual([
						["quarantined", "quarantined"],
						["admitted"],
					])

					expect(where(yield* inLog(idOf(suspect)))).toEqual(nowhere)
					expect(where(yield* inLog(idOf(loan)))).toEqual(nowhere)
					expect(where(yield* inLog(idOf(honest)))).toEqual(everywhere)
					expect(yield* subscribed(idOf(honest))).toEqual([idOf(honest)])
					expect(yield* Effect.flatMap(EventStore, (store) => store.count(members))).toBe(1)

					// Received in one push, at one time: listed by id.
					const listed = yield* Quarantine.list()
					expect(listed.map((entry) => [String(entry.event.id), entry.reason, entry.origin])).toEqual(
						[
							[idOf(suspect), "a suspect member", "phone-q"],
							[idOf(loan), Admission.parentQuarantined(idOf(suspect)), "phone-q"],
						].sort(([a], [b]) => (a! < b! ? -1 : 1))
					)
					expect(yield* Quarantine.list({ origin: "phone-other" })).toEqual([])

					// Pushed again, it stays quarantined; a later child of it follows it.
					const later: WireEvent = {
						tag: "BookLoaned",
						payload: {},
						backlinks: { book, member: idOf(suspect) },
						at: DateTime.add(at, { seconds: 2 }),
					}
					expect(yield* push("phone-q", chainOf("phone-q", suspect), chainOf("phone-q", later))).toEqual([
						["quarantined"],
						["quarantined"],
					])
					expect(where(yield* inLog(idOf(later)))).toEqual(nowhere)
				}).pipe(Effect.provide(hub()))
		)

		it.effect("accepted, it joins the folds at its position of acceptance; a child waits for its parent", () =>
			Effect.gen(function* () {
				const at = DateTime.makeUnsafe(Math.floor(Date.now() / 1000) * 1000)
				const book = yield* bookOnHub
				const suspect: WireEvent = { tag: "MemberRegistered", payload: { name: "Suspect Sue" }, backlinks: {}, at }
				const loan: WireEvent = {
					tag: "BookLoaned",
					payload: {},
					backlinks: { book, member: idOf(suspect) },
					at: DateTime.add(at, { seconds: 1 }),
				}
				yield* push("phone-q", chainOf("phone-q", suspect, loan))
				const before = yield* (yield* Sequenced).head.current

				const early = yield* Effect.flip(Quarantine.accept(idOf(loan)))
				expect(early).toMatchObject({ _tag: "ParentStillQuarantined", parentId: idOf(suspect) })

				const accepted = yield* Quarantine.accept(idOf(suspect))
				expect(accepted.position).toBe(sequencePosition(before + 1))
				expect(where(yield* inLog(idOf(suspect)))).toEqual(everywhere)
				const stored = yield* Effect.flatMap(EventStore, (store) => store.getById(idOf(suspect)))
				expect(DateTime.toEpochMillis(stored.stored.persistedAt)).toBe(DateTime.toEpochMillis(accepted.persistedAt))

				// Positions issued before the acceptance do not include it; reads after them do.
				const after = yield* Effect.flatMap(EventStore, (store) =>
					Effect.flatMap(store.query(members, { from: sequencePosition(before) }), Stream.runCollect)
				)
				expect(Array.from(after).map((event) => String(event.id))).toEqual([idOf(suspect)])

				yield* Quarantine.accept(idOf(loan))
				expect(where(yield* inLog(idOf(loan)))).toEqual(everywhere)
				expect(yield* Quarantine.list()).toEqual([])
				expect(yield* Effect.flip(Quarantine.accept(idOf(loan)))).toMatchObject({
					_tag: "QuarantinedEventNotFound",
				})
			}).pipe(Effect.provide(hub()))
		)

		it.effect("rejected, a rejection event names it and it never enters the log", () =>
			Effect.gen(function* () {
				const at = DateTime.makeUnsafe(Math.floor(Date.now() / 1000) * 1000)
				const suspect: WireEvent = { tag: "MemberRegistered", payload: { name: "Suspect Stan" }, backlinks: {}, at }
				yield* push("phone-q", chainOf("phone-q", suspect))

				const { rejection } = yield* Quarantine.reject(idOf(suspect), "forged on a stolen phone")
				const store = yield* EventStore
				const recorded = yield* store.getById(rejection)
				expect(recorded.tag).toBe(Quarantine.REJECTED_TAG)
				expect(recorded.payload).toEqual({
					eventId: idOf(suspect),
					tag: "MemberRegistered",
					origin: "phone-q",
					reason: "forged on a stolen phone",
				})
				expect(where(yield* inLog(idOf(suspect)))).toEqual(nowhere)
				expect(yield* Quarantine.list()).toEqual([])
			}).pipe(Effect.provide(hub()))
		)
	})
}

