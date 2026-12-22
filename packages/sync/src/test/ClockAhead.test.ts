/**
 * Recorded time at the hub (TM02, `docs/architecture/threat-model.md` §5), with
 * the test clock: an event claimed more than 5 minutes ahead of the hub's clock
 * is quarantined (`ClockAhead`), never refused, and released into the log once
 * the clock passes its claimed time; an event claimed before the device's last
 * acknowledged sync is admitted and flagged.
 */
import { describe, expect, it } from "@effect/vitest"
import { Actor } from "causalog"
import { DateTime, Duration, Effect, Layer, Option, Result, Schema as S, Stream } from "effect"
import { TestClock } from "effect/testing"

import * as DeviceClock from "../../../causalog/src/DeviceClock.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { Memory } from "../../../causalog/src/memory.js"
import { SyncStatus } from "../../../causalog/src/SyncPorts.js"
import { BOOK, MARY } from "../../../causalog/src/test/libraryFixture.js"
import { PushSchedulerLive } from "../device/PushScheduler.js"
import { pushOnce } from "../device/SyncClient.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import * as Quarantine from "../hub/Quarantine.js"
import { beforeClockFlag, chainResult } from "../hub/SyncRpcServer.js"
import { OLDER_THAN_LAST_SYNC, SyncServer, layer as hubServer } from "../hub/SyncServer.js"
import { inProcess } from "./hubInProcess.js"
import { quarantineRegistry } from "./quarantineHubContract.js"

import type { ClockAheadOption } from "../hub/SyncServer.js"

/** The hub's clock at the start of every test. */
const NOW = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z")
const at = (offset: Duration.Input) => DateTime.addDuration(NOW, offset)
const ago = (offset: Duration.Input) => DateTime.subtractDuration(NOW, offset)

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

const chainOf = (...events: ReadonlyArray<WireEvent>) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "phone-c",
		createdAt: DateTime.formatIso(events[0]!.at),
		events: events.map(wireEvent),
	})

const idOf = (event: WireEvent): string => String(wireEvent(event).id)

const member = (name: string, when: DateTime.Utc): WireEvent => ({
	tag: "MemberRegistered",
	payload: { ...MARY, name },
	backlinks: {},
	at: when,
})
const book = (title: string, when: DateTime.Utc): WireEvent => ({
	tag: "BookAdded",
	payload: { ...BOOK, title },
	backlinks: {},
	at: when,
})
const loan = (of: WireEvent, by: WireEvent, when: DateTime.Utc): WireEvent => ({
	tag: "BookLoaned",
	payload: {},
	backlinks: { book: idOf(of), member: idOf(by) },
	at: when,
})

/** Pushes chains from the device: each event's verdict, reason and flag, per chain. */
const push = (...chains: ReadonlyArray<ReturnType<typeof chainOf>>) =>
	Effect.flatMap(SyncServer, (server) => server.processBatch({ chains, origin: "phone-c" }, courier)).pipe(
		Effect.map((outcomes) =>
			outcomes.map((o) => {
				if (Result.isFailure(o.result)) return [o.result.failure._tag]
				return o.result.success.verdicts.map((v) =>
					[v.verdict, v.reason, v.flag].filter((part) => part !== undefined).join(" ")
				)
			})
		)
	)

/** Whether the hub's log holds `event`, and when it recorded it. */
const recorded = (event: WireEvent) =>
	Effect.flatMap(EventStore, (store) => store.getById(idOf(event))).pipe(
		Effect.map((held) => Option.some(DateTime.toEpochMillis(held.stored.persistedAt))),
		Effect.catchTag("EventNotFoundError", () => Effect.succeed(Option.none<number>()))
	)

const quarantined = Effect.map(Quarantine.list(), (held) => held.map((entry) => [entry.event.tag, entry.reason]))

/** The application's check: a loan is suspect (a reason of its own). */
const suspectLoans: Admission.Check<Actor.Value> = (event) =>
	Effect.succeed(event.tag === "BookLoaned" ? Admission.quarantined("a suspect loan") : undefined)

const hubWith = (options: { readonly clockAhead?: ClockAheadOption; readonly suspectLoans?: boolean } = {}) =>
	hubServer({
		admit: Admission.make(quarantineRegistry, {
			standing: () => Effect.succeed(Admission.everything),
			...(options.suspectLoans === true ? { checks: [suspectLoans] } : {}),
		}),
		receive: Receive.everything,
		backupSafe: BackupSafe.atHead,
		...(options.clockAhead === undefined ? {} : { clockAhead: options.clockAhead }),
	}).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(quarantineRegistry))))

/** Runs `effect` on a fresh hub with the test clock at {@link NOW}. */
const onHub = <A, E>(
	effect: Effect.Effect<A, E, SyncServer | Layer.Success<ReturnType<typeof hubWith>>>,
	options?: Parameters<typeof hubWith>[0]
) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(DateTime.toEpochMillis(NOW))
		return yield* effect
	}).pipe(Effect.provide(hubWith(options)))

describe("ClockAhead (TM02)", () => {
	it.effect("a +10 min event is quarantined, released after 10 minutes, and joins the folds", () =>
		onHub(
			Effect.gen(function* () {
				const ahead = member("Future Fay", at("10 minutes"))
				const inWindow = member("Nearly Nia", at("4 minutes"))
				expect(yield* push(chainOf(ahead), chainOf(inWindow))).toEqual([["quarantined ClockAhead"], ["admitted"]])
				expect(Option.isNone(yield* recorded(ahead))).toBe(true)
				expect(yield* quarantined).toEqual([["MemberRegistered", "ClockAhead"]])

				// Resent, it is held again; nothing is refused.
				expect(yield* push(chainOf(ahead))).toEqual([["quarantined ClockAhead"]])

				// Nine minutes on: still ahead of the hub's clock.
				yield* TestClock.adjust("9 minutes")
				expect(yield* Quarantine.releaseDue()).toEqual([])

				// Ten minutes on, the next batch (even an empty one) releases it.
				yield* TestClock.adjust("1 minute")
				expect(yield* push()).toEqual([])
				expect(yield* quarantined).toEqual([])
				expect(yield* recorded(ahead)).toEqual(Option.some(DateTime.toEpochMillis(at("10 minutes"))))

				// In the folds: a query of the tag sees it, by its claimed time.
				const store = yield* EventStore
				const names = yield* Effect.flatMap(
					store.query(makeLineageEventFilter(quarantineRegistry, "MemberRegistered")),
					Stream.runCollect
				).pipe(Effect.map((events) => Array.from(events, (event) => (event.payload as { name: string }).name)))
				expect(names).toEqual(["Nearly Nia", "Future Fay"])
			})
		)
	)

	it.effect("an event backlinking a ClockAhead event is held with it, and released after it", () =>
		onHub(
			Effect.gen(function* () {
				const fay = member("Future Fay", at("10 minutes"))
				const later = book("Later", at("10 minutes"))
				const theirLoan = loan(later, fay, at("11 minutes"))
				expect(yield* push(chainOf(fay, later, theirLoan))).toEqual([
					["quarantined ClockAhead", "quarantined ClockAhead", "quarantined ClockAhead"],
				])

				// A later push, claimed now (its device's clock corrected), backlinking a held event.
				const now = book("Now", NOW)
				const nowLoan = loan(now, fay, NOW)
				expect(yield* push(chainOf(now, nowLoan))).toEqual([["admitted", "quarantined ClockAhead"]])

				// At +10 min: the member, the book and the corrected loan; the +11 min loan waits.
				yield* TestClock.adjust("10 minutes")
				const released = yield* Quarantine.releaseDue()
				expect(new Set(released)).toEqual(new Set([idOf(fay), idOf(later), idOf(nowLoan)]))
				expect(yield* quarantined).toEqual([["BookLoaned", "ClockAhead"]])

				yield* TestClock.adjust("1 minute")
				expect(yield* Quarantine.releaseDue()).toEqual([idOf(theirLoan)])
				expect(Option.isSome(yield* recorded(theirLoan))).toBe(true)
			})
		)
	)

	it.effect("an event backlinking a ClockAhead event still runs its checks: they decide over the clock", () =>
		onHub(
			Effect.gen(function* () {
				const fay = member("Future Fay", at("10 minutes"))
				const later = book("Later", at("10 minutes"))
				expect(yield* push(chainOf(fay, later, loan(later, fay, NOW)))).toEqual([
					["quarantined ClockAhead", "quarantined ClockAhead", "quarantined a suspect loan"],
				])

				// Released with its parents? No: the application's quarantine is a hub command's to settle.
				yield* TestClock.adjust("10 minutes")
				expect(yield* Quarantine.releaseDue()).toHaveLength(2)
				expect(yield* quarantined).toEqual([["BookLoaned", "a suspect loan"]])
			}),
			{ suspectLoans: true }
		)
	)

	it.effect("a hub command may accept a ClockAhead event before the clock passes", () =>
		onHub(
			Effect.gen(function* () {
				const ahead = member("Future Fay", at("1 hour"))
				expect(yield* push(chainOf(ahead))).toEqual([["quarantined ClockAhead"]])
				yield* Quarantine.accept(idOf(ahead))
				// Resent while still ahead: the log holds it, so it is admitted again, not held twice.
				expect(yield* push(chainOf(ahead))).toEqual([["admitted"]])
				expect(yield* quarantined).toEqual([])
			})
		)
	)

	it.effect("the window is an option: 1 minute, or false for none", () =>
		Effect.gen(function* () {
			const ahead = member("Future Fay", at("2 minutes"))
			expect(yield* onHub(push(chainOf(ahead)), { clockAhead: "1 minute" })).toEqual([["quarantined ClockAhead"]])
			expect(yield* onHub(push(chainOf(ahead)))).toEqual([["admitted"]])
			expect(yield* onHub(push(chainOf(member("Far Fay", at("1 day")))), { clockAhead: false })).toEqual([
				["admitted"],
			])
		})
	)
})

describe("events older than the device's last sync (TM02)", () => {
	it.effect("a -1 day event is admitted and flagged; one claimed after the last sync is not", () =>
		onHub(
			Effect.gen(function* () {
				// The device's first sync: nothing to compare with, nothing flagged.
				expect(yield* push(chainOf(member("Old Olga", ago("2 days"))))).toEqual([["admitted"]])

				yield* TestClock.adjust("1 hour")
				const slow = member("Slow Sam", ago("1 day"))
				const fresh = member("Fresh Fern", at("30 minutes"))
				expect(yield* push(chainOf(slow), chainOf(fresh))).toEqual([
					[`admitted ${OLDER_THAN_LAST_SYNC}`],
					["admitted"],
				])
				expect(Option.isSome(yield* recorded(slow))).toBe(true)
			})
		)
	)

	it.effect("a version 7 device gets the verdicts without the flag", () =>
		onHub(
			Effect.gen(function* () {
				yield* push(chainOf(member("Old Olga", ago("2 days"))))
				yield* TestClock.adjust("1 hour")
				const chain = chainOf(member("Slow Sam", ago("1 day")))
				const server = yield* SyncServer
				const [outcome] = yield* server.processBatch({ chains: [chain], origin: "phone-c" }, courier)
				const v8 = chainResult(outcome!)
				expect(v8.verdicts[0]).toMatchObject({ verdict: "admitted", flag: OLDER_THAN_LAST_SYNC })
				const v7 = beforeClockFlag(v8)
				expect(v7.verdicts[0]).toEqual({ eventId: v8.verdicts[0]!.eventId, verdict: "admitted" })
			})
		)
	)
})

describe("the device and the hub's clock (TM02)", () => {
	/** A device on its own memory store, pushing to a hub in process (5 minutes' window). */
	const device = Layer.mergeAll(
		PushSchedulerLive("phone-c"),
		inProcess("phone-c", courier).pipe(Layer.provide(hubWith()))
	).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(quarantineRegistry))))

	const write = (name: string) =>
		Effect.flatMap(EventStore, (store) =>
			store.append(
				DraftEventChain.create(quarantineRegistry).add("m", {
					tag: "MemberRegistered",
					payload: { name },
					backlinks: {},
				} as never)
			)
		)

	const progress = Effect.flatMap(SyncStatus, (status) => status.syncProgress()).pipe(
		Effect.map((stats) => stats.find((s) => s.tag === "MemberRegistered"))
	)

	it.effect("a device a day slow: its events are uploaded, flagged in syncProgress; one 10 minutes fast: quarantined", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(NOW))
			yield* write("On time")
			expect(yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })).toMatchObject({ _tag: "Sent", acked: 1 })

			yield* TestClock.adjust("1 hour")
			yield* write("A day slow").pipe(Effect.provide(DeviceClock.layer({ offset: "-1 day" })))
			expect(yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })).toMatchObject({ _tag: "Sent", acked: 1 })
			expect(yield* progress).toMatchObject({
				uploaded: 2,
				reasons: [{ outcome: "Flagged", reason: OLDER_THAN_LAST_SYNC, count: 1 }],
			})

			yield* write("Ten minutes fast").pipe(Effect.provide(DeviceClock.layer({ offset: "10 minutes" })))
			expect(yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })).toMatchObject({ _tag: "Sent", quarantined: 1 })
			expect(yield* progress).toMatchObject({
				uploaded: 2,
				quarantined: 1,
				reasons: [
					{ outcome: "Flagged", reason: OLDER_THAN_LAST_SYNC, count: 1 },
					{ outcome: "Quarantined", reason: Admission.CLOCK_AHEAD, count: 1 },
				],
			})
		}).pipe(Effect.provide(device))
	)
})
