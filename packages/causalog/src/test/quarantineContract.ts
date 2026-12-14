/**
 * The hub's quarantine (`QuarantineStore`, SEC02), as every store a hub runs
 * on keeps it: apart from the log, so a held event is in no read of it; held
 * once (a second hold keeps the first record); listed oldest received first;
 * released by id; and, for a store that outlives its process, still there
 * when the store is opened again.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option } from "effect"

import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventStore } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { QuarantineStore } from "../SyncPorts.js"
import { layoutRegistry } from "./layoutContract.js"

import type { Layer } from "effect"
import type { QuarantinedEvent } from "../SyncPorts.js"

export interface QuarantineContractOptions {
	/** A store layer (over `layoutRegistry`) on a fresh backing; called once per test. */
	readonly fresh: () => Layer.Layer<QuarantineStore | EventStore, unknown>
	/**
	 * Two layers over one durable backing, for a store that outlives its
	 * process: what the first holds, the second reads.
	 */
	readonly reopened?: () => readonly [
		Layer.Layer<QuarantineStore | EventStore, unknown>,
		Layer.Layer<QuarantineStore | EventStore, unknown>,
	]
}

/** A `Thing` as a device would push it, held at `receivedAt` (epoch ms). */
export const heldThing = (name: string, receivedAt: number, reason = "a test check"): QuarantinedEvent => {
	const occurredAt = DateTime.makeUnsafe(1_700_000_000_000)
	const payload = { name }
	return {
		event: {
			id: toWireEventId(hashEvent({ tag: "Thing", payload, occurredAt, backlinks: {} })),
			tag: "Thing",
			payload,
			occurredAt,
			persistedAt: DateTime.makeUnsafe(receivedAt),
			backlinks: {},
		},
		reason,
		origin: "phone-q",
		receivedAt: DateTime.makeUnsafe(receivedAt),
	}
}

export const quarantineContract = (name: string, options: QuarantineContractOptions): void => {
	describe(`${name}: the hub's quarantine (SEC02)`, () => {
		it.effect("holds an event apart from the log: in no read of it, listed with its reason, origin and receipt", () =>
			Effect.gen(function* () {
				const quarantine = yield* QuarantineStore
				const store = yield* EventStore
				const held = heldThing("held back", 1_700_000_001_000)
				yield* quarantine.hold(held)

				const got = Option.getOrThrow(yield* quarantine.get(String(held.event.id)))
				expect(got).toMatchObject({ reason: "a test check", origin: "phone-q" })
				expect(got.event).toMatchObject({ id: held.event.id, tag: "Thing", payload: { name: "held back" } })
				expect(DateTime.toEpochMillis(got.receivedAt)).toBe(1_700_000_001_000)
				expect(DateTime.toEpochMillis(got.event.occurredAt)).toBe(1_700_000_000_000)

				const things = makeLineageEventFilter(layoutRegistry, "Thing")
				expect(yield* store.count(things)).toBe(0)
				expect(yield* Effect.flip(store.getById(String(held.event.id)))).toMatchObject({
					_tag: "EventNotFoundError",
				})
			}).pipe(Effect.provide(options.fresh()))
		)

		it.effect("holds once, lists oldest received first, and releases by id", () =>
			Effect.gen(function* () {
				const quarantine = yield* QuarantineStore
				const late = heldThing("late", 1_700_000_003_000)
				const early = heldThing("early", 1_700_000_002_000)
				yield* quarantine.hold(late)
				yield* quarantine.hold(early)
				yield* quarantine.hold({ ...late, reason: "a second hold" })

				const listed = yield* quarantine.list()
				expect(listed.map((entry) => entry.event.id)).toEqual([early.event.id, late.event.id])
				expect(listed[1]!.reason).toBe("a test check")

				yield* quarantine.release(String(early.event.id))
				yield* quarantine.release("not-held")
				expect((yield* quarantine.list()).map((entry) => entry.event.id)).toEqual([late.event.id])
				expect(Option.isNone(yield* quarantine.get(String(early.event.id)))).toBe(true)
			}).pipe(Effect.provide(options.fresh()))
		)

		const reopened = options.reopened
		if (reopened !== undefined) {
			it.effect("is still there when the store is opened again", () =>
				Effect.gen(function* () {
					const [first, second] = reopened()
					const held = heldThing("kept", 1_700_000_004_000)
					yield* Effect.flatMap(QuarantineStore, (quarantine) => quarantine.hold(held)).pipe(
						Effect.provide(first)
					)
					const got = yield* Effect.flatMap(QuarantineStore, (quarantine) =>
						quarantine.get(String(held.event.id))
					).pipe(Effect.provide(second))
					expect(Option.getOrThrow(got).event.id).toBe(held.event.id)
				})
			)
		}
	})
}
