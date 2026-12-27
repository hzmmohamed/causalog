/**
 * The hub and a backlink required of new events (AE13,
 * `docs/architecture/required-backlinks.md` §3 and §5, tests 11–13): a device
 * on the older build sends onboardings at the old revision without the key.
 * Every store accepts them by `rev`; the hub also judges the sender by its
 * hub-recorded fingerprint (DR-20 rule 4), which PR144 records. Until PR144
 * merges, the hub has no recorded fingerprint to judge by: tests 11 and 13
 * hold already (by `rev` alone) and must stay green under PR144; test 12, the
 * refusal of a device that already writes the key, is `it.fails` until then.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Result, Schema as S } from "effect"

import { WireChainSchema } from "../protocol/WireChain.js"
import { isRetryable } from "../protocol/SyncProtocol.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { SyncServer } from "../hub/SyncServer.js"

import type { EventChain } from "../../../causalog/src/EventChain.js"
import { trustedServer } from "./trustedServer.js"
import type { ChainOutcome } from "../hub/SyncServer.js"

const registry = Registry.define({
	Org: {
		DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		DeviceReceived: { payload: { serial: S.String }, oneFactPer: ["serial"], authoring: "device" },
		CourierOnboarded: { payload: { name: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["name"], authoring: "device" },
	},
}).addBacklink("CourierOnboarded", { key: "device", target: "DeviceReceived", required: "from-now" })

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const iso = DateTime.formatIso(at)
type WireId = ReturnType<typeof toWireEventId>

const event = (tag: string, payload: unknown, backlinks: Record<string, WireId> = {}, rev?: number) => ({
	id: toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks })),
	tag,
	payload,
	backlinks,
	occurredAt: iso,
	...(rev === undefined ? {} : { rev }),
})

const chainOf = (deviceId: string, ...events: ReadonlyArray<ReturnType<typeof event>>): EventChain =>
	S.decodeSync(WireChainSchema)({ chainId: crypto.randomUUID(), origin: deviceId, createdAt: iso, events })

const depot = event("DepotOpened", { name: "north" })
const device = event("DeviceReceived", { serial: "d-1" })
/** Recorded on build n (revision 0), without the key. */
const oldOnboarding = (name: string) => event("CourierOnboarded", { name }, { depot: depot.id }, 0)
/** Recorded on build n+1 (revision 1), with the key. */
const newOnboarding = (name: string) => event("CourierOnboarded", { name }, { depot: depot.id, device: device.id }, 1)

const hubLayer = () => Layer.fresh(trustedServer).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))

const verdicts = (outcomes: ReadonlyArray<ChainOutcome>) =>
	outcomes.map((o) => (Result.isSuccess(o.result) ? "admitted" : o.result.failure._tag))

describe("the hub and a from-now backlink (AE13)", () => {
	it.effect("refuses an event at rev = requiredFrom without the key, from any device, for good", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			yield* hub.processBatch({ chains: [chainOf("phone-1", depot, device)], origin: "phone-1" })
			const malformed = event("CourierOnboarded", { name: "eve" }, { depot: depot.id }, 1)
			const outcomes = yield* hub.processBatch({ chains: [chainOf("phone-1", malformed)], origin: "phone-1" })
			expect(verdicts(outcomes)).toEqual(["BacklinkMissing"])
			const failure = outcomes[0]!.result
			expect(Result.isFailure(failure) && isRetryable(failure.failure)).toBe(false)
			expect(String(Result.isFailure(failure) && failure.failure.message)).toContain('lacks backlink "device"')
		}).pipe(Effect.provide(hubLayer()))
	)

	// Test 11. Holds today by `rev` alone; under PR144 it holds because the device's recorded fingerprint has
	// CourierOnboarded below revision 1.
	it.effect("accepts rev = requiredFrom − 1 without the key from a device on the older build", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const outcomes = yield* hub.processBatch({
				chains: [chainOf("phone-old", depot, oldOnboarding("ada"))],
				origin: "phone-old",
			})
			expect(verdicts(outcomes)).toEqual(["admitted"])
			const store = yield* EventStore
			const stored = yield* store.getById(oldOnboarding("ada").id as never)
			expect(stored.backlinks).toEqual({ depot: depot.id })
		}).pipe(Effect.provide(hubLayer()))
	)

	// Test 12. The hub cannot tell yet: it records no fingerprint per device (PR144). A device whose last
	// acknowledged sync already carried revision 1 runs a build that writes the key, so its old-revision
	// onboarding without it is malformed: refused as a defect (`BacklinkMissing`, reason
	// "device-knows-revision"), whatever older fingerprint it claims in a later handshake.
	it.effect.fails("PR144: refuses rev = requiredFrom − 1 without the key from a device whose recorded fingerprint is at requiredFrom", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const first = yield* hub.processBatch({
				chains: [chainOf("phone-new", depot, device, newOnboarding("bo"))],
				origin: "phone-new",
			})
			expect(verdicts(first)).toEqual(["admitted"])
			const outcomes = yield* hub.processBatch({
				chains: [chainOf("phone-new", oldOnboarding("cy"))],
				origin: "phone-new",
			})
			expect(verdicts(outcomes)).not.toEqual(["admitted"])
		}).pipe(Effect.provide(hubLayer()))
	)

	// Test 13. Holds today by `rev` alone; under PR144 it holds because the hub moves a device's recorded
	// fingerprint only at an acknowledged sync after which nothing from before is pending (note §6, question 5).
	it.effect("accepts queued rev = requiredFrom − 1 events from a device updated while offline", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			// Queued on build n, pushed on build n+1 together with a new onboarding.
			const outcomes = yield* hub.processBatch({
				chains: [
					chainOf("phone-updated", depot, device, oldOnboarding("di")),
					chainOf("phone-updated", newOnboarding("ed")),
				],
				origin: "phone-updated",
			})
			expect(verdicts(outcomes)).toEqual(["admitted", "admitted"])
		}).pipe(Effect.provide(hubLayer()))
	)
})
