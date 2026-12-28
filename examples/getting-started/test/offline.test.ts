// docs-site/guide/offline.md: a query atom's answer is provisional while the phone holds events the hub has not
// acknowledged; the hub's refusal arrives as an event the same query folds, and the request stays.
import { Effect, Layer, Option, Stream } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import type { AsyncResult } from "effect/reactivity"
import { Actor } from "causalog"
import { Memory } from "causalog/memory"
import { CommandAtom, QueryAtom } from "@causalog/atom"
import { describe, expect, it } from "vitest"

import { CourierOnboarded, DaysOff, DecideDayOff, leave, RequestDayOff, statusOf } from "../src/offline.ts"

/** The first answer of `atom` that satisfies `predicate`. */
const until = <A, E>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>, predicate: (a: A) => boolean) =>
	AtomRegistry.toStreamResult(registry, atom).pipe(
		Stream.filter(predicate),
		Stream.runHead,
		Effect.map(Option.getOrThrow),
		Effect.timeout("2 seconds")
	)

const phone = Effect.gen(function* () {
	// #region atom
	// The phone's store (memory here; SQLite or key-value on a device) and the courier the commands run as.
	const runtime = Atom.runtime(Layer.mergeAll(Memory.layer(leave), Layer.succeed(Actor.Host.Any, Actor.test())))
	const registry = AtomRegistry.make()
	const onboard = CommandAtom.make(CourierOnboarded, { source: "local", runtime })
	const request = CommandAtom.make(RequestDayOff, { source: "local", runtime })

	registry.set(onboard, { name: "Mona" })
	const courier = (yield* AtomRegistry.getResult(registry, onboard, { suspendOnWaiting: true })).ids.courierOnboarded
	const daysOff = QueryAtom.make(DaysOff, { courier }, { source: "local", runtime })
	const unmount = registry.mount(daysOff)

	// No network: the request is recorded on the phone and the screen shows it at once.
	registry.set(request, { courier, day: "2026-12-24" })
	const asked = yield* until(registry, daysOff, (answer) => answer.value.length === 1)
	// asked.provisional: the phone holds events the hub has not acknowledged yet.
	// statusOf(asked.value): [{ day: "2026-12-24", status: "requested" }]
	// #endregion atom

	// #region rejection
	// The hub decides and sync brings its decision back to the phone, as an event. (Here, recorded in the phone's
	// store directly: sync is not part of this example.)
	const requested = statusOf(asked.value)[0]!.request
	const decide = CommandAtom.make(DecideDayOff, { source: "local", runtime })
	registry.set(decide, { request: requested, granted: false, reason: "Christmas Eve is fully booked." })
	const decided = yield* until(registry, daysOff, (answer) => answer.value.length === 2)
	// statusOf(decided.value): [{ day: "2026-12-24", status: "refused", reason: "Christmas Eve is fully booked." }]
	// #endregion rejection

	unmount()
	registry.dispose()
	return { asked, decided, requested }
})

describe("offline", () => {
	it("a request shows at once, provisional; the hub's refusal is an event the same query folds", async () => {
		const { asked, decided, requested } = await Effect.runPromise(phone)
		expect(asked.provisional).toBe(true)
		expect(asked.pendingLocal).toBeGreaterThan(0)
		expect(statusOf(asked.value)).toEqual([{ request: requested, day: "2026-12-24", status: "requested", reason: undefined }])
		// Not a rollback: the request is still there, and the refusal sits beside it.
		expect(statusOf(decided.value)).toEqual([
			{ request: requested, day: "2026-12-24", status: "refused", reason: "Christmas Eve is fully booked." },
		])
	})
})
