/**
 * The hub's quarantine on the memory store (the contract), and on the device:
 * a quarantined event is recorded `Quarantined` with its reason, counted in
 * `syncProgress`, and never offered again.
 */
import { describe, expect, it } from "@effect/vitest"
import { Actor } from "causalog"
import { Effect, Layer } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { SyncStatus } from "../../../causalog/src/SyncPorts.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"
import { layer as schedulerLayer } from "../device/PushScheduler.js"
import { pushOnce } from "../device/PushWorker.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import { layer as hubServer } from "../hub/SyncServer.js"
import { inProcess } from "./hubInProcess.js"
import { quarantineHubContract, quarantineRegistry } from "./quarantineHubContract.js"

import type { Hub } from "../../../causalog/src/SyncPorts.js"

quarantineHubContract("memory store", { store: (registry) => Memory.layer(registry) })

/** The device's hub: in process, over a hub whose application check quarantines suspect members. */
const quarantiningHub: Layer.Layer<Hub> = inProcess("phone-d", {
	actor: Actor.test(undefined, { principals: { account: "courier" } }) as Actor.Value,
}).pipe(
	Layer.provide(
		hubServer({
			admit: Admission.make(quarantineRegistry, {
				standing: () => Effect.succeed(Admission.everything),
				checks: [
					(event) =>
						Effect.succeed(
							event.tag === "MemberRegistered" &&
								String((event.payload as { name?: unknown }).name).startsWith("Suspect")
								? Admission.quarantined("a suspect member")
								: undefined
						),
				],
			}),
			receive: Receive.everything,
				backupSafe: BackupSafe.atHead,
				// The test clock starts at 1970: every event here is claimed decades ahead (ClockAhead has its own tests).
				clockAhead: false,
		})
	),
	Layer.provide(Layer.fresh(Memory.layer(quarantineRegistry)))
)

const device = Layer.mergeAll(schedulerLayer("phone-d"), quarantiningHub).pipe(
	Layer.provideMerge(Layer.fresh(Memory.layer(quarantineRegistry)))
)

describe("the device and the hub's quarantine (SEC02)", () => {
	it.effect("records a quarantined event with its reason and stops offering it", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.make(quarantineRegistry)
					.add("suspect", { tag: "MemberRegistered", payload: { name: "Suspect Sid" }, backlinks: {} } as never)
					.add("honest", { tag: "MemberRegistered", payload: { name: "Honest Hana" }, backlinks: {} } as never)
			)
			expect(yield* pendingEvents).toHaveLength(2)

			const first = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(first).toMatchObject({ _tag: "Sent", acked: 1, quarantined: 1 })
			expect(yield* pendingEvents).toHaveLength(0)

			const progress = yield* (yield* SyncStatus).syncProgress()
			expect(progress.find((p) => p.tag === "MemberRegistered")).toMatchObject({
				quarantined: 1,
				reasons: [{ outcome: "Quarantined", reason: "a suspect member", count: 1 }],
			})

			// Nothing left to offer: the quarantined event is not sent again.
			const second = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(second._tag).not.toBe("Sent")
		}).pipe(Effect.provide(device))
	)
})
