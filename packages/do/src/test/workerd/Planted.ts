/**
 * #223 (C1): two cases planted in the harness's Worker, registered the way the conformance suite registers its own
 * (through `@effect/vitest`, which the Worker's bundle replaces with its collector). One fails with a message of its
 * own, one never ends. `Workerd.test.ts` checks that the Worker reports the first as failing with that message and
 * the second as failing once 10 seconds have passed; it repeats the titles and the message, since importing this
 * module would register the two cases in vitest. vitest never runs this file (it is not a `.test.ts`).
 */
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"

describe("#223: planted", () => {
	it.effect("a case that fails", () =>
		Effect.sync(() => {
			throw new Error("planted: the seventh parcel is missing from the manifest")
		})
	)
	it.effect("a case that never ends", () => Effect.never)
})
