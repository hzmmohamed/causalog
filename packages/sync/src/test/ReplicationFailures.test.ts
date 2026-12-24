/**
 * #494 (SY-2, B-3): what a device's replication fails with. `replicateFromRemote` passes the hub's answers on (an
 * event it does not hold, its own storage failures, a transport failure), and the replicator names an event the
 * remote served wrong as `ReplicatedEventRejected`, with the store's reason.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer } from "effect"

import { hashEvent, PayloadNotCanonical, toWireEventId } from "../../../causalog/src/EventHash.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { Memory } from "../../../causalog/src/memory.js"
import { ContentAddressMismatch, StorageBusy } from "../../../causalog/src/StoreErrors.js"
import { Hub, HubUnreachable, SyncInbox } from "../../../causalog/src/SyncPorts.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { makeReplicator } from "../device/Replicator.js"
import { constant } from "../device/ReplicationStream.js"
import { layerMemory } from "../device/StreamState.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { inProcess, stubHub } from "./hubInProcess.js"

import type { FetchEventResponse, HubService } from "../../../causalog/src/SyncPorts.js"

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")

/** A member registering, as a hub serves it. */
const served = (name: string): FetchEventResponse => {
	const payload = { name }
	return {
		id: toWireEventId(hashEvent({ tag: "MemberRegistered", payload, occurredAt: at, backlinks: {} })),
		tag: "MemberRegistered",
		payload,
		occurredAt: at,
		persistedAt: at,
		backlinks: {},
	} as FetchEventResponse
}

/** A device's own memory store. */
const deviceStore = Layer.fresh(Memory.layer(libraryRegistry))

/** A hub in process on its own memory store, which holds nothing. */
const emptyHub = inProcess().pipe(Layer.provide(Layer.fresh(SyncServerLive).pipe(Layer.provide(deviceStore))))

/** The device's `replicateFromRemote` of `eventId`, over `hub`: its failure. */
const replicateOver = (hub: Layer.Layer<Hub>, eventId: string) =>
	Effect.flatMap(SyncInbox, (inbox) => inbox.replicateFromRemote(eventId)).pipe(
		Effect.flip,
		Effect.provide(Layer.merge(deviceStore, hub))
	)

/** A selection of members, as a device replicates it. */
const members = constant("members", [makeLineageEventFilter(libraryRegistry, "MemberRegistered")])

/** A hub whose page names `page`'s one event and whose `FetchEvent` answers with `fetchEvent`. */
const pagingHub = (page: FetchEventResponse, fetchEvent: HubService["fetchEvent"]) =>
	stubHub({
		fetchByFilter: () => Effect.succeed({ events: [page], ancestorIds: [], totalCount: 1 }),
		fetchEvent,
	})

/** `makeReplicator`'s run of {@link members} over `hub`: its failure. */
const runOver = (hub: Layer.Layer<Hub>) =>
	Effect.flatMap(makeReplicator, (replicator) => replicator.run(members)).pipe(
		Effect.flip,
		Effect.provide(Layer.mergeAll(deviceStore, layerMemory, hub))
	)

describe("#494: replication's failures", () => {
	it.effect.fails("#494: replication passes the hub's answer on, and a drop mid-fetch stays a transport failure", () =>
		Effect.gen(function* () {
			const missing = served("Nobody").id

			// An event the hub does not hold: the hub's own answer.
			const hubAnswer = yield* Effect.flatMap(Hub, (hub) => hub.fetchEvent(missing)).pipe(
				Effect.flip,
				Effect.provide(emptyHub)
			)
			expect(hubAnswer._tag).toMatch(/NotFound/)
			const notFound = yield* replicateOver(emptyHub, missing)
			expect(notFound._tag).toBe(hubAnswer._tag)
			expect(notFound._tag).not.toBe("StorageRejected")

			// The hub out of reach: that failure, as it came.
			const dropped = new HubUnreachable({ message: "socket hang up" })
			const unreachable = yield* replicateOver(stubHub({ fetchEvent: () => Effect.fail(dropped) }), missing)
			expect(unreachable).toBe(dropped)
			expect(unreachable._tag).not.toBe("StorageUnreachable")

			// The hub's own storage busy: StorageBusy.
			const busy = yield* replicateOver(
				stubHub({ fetchEvent: () => Effect.fail(new StorageBusy({ message: "deadlock detected", code: "40P01" })) }),
				missing
			)
			expect(busy._tag).toBe("StorageBusy")

			// The replicator: the page names one id, and its fetch then drops.
			const page = served("Mary")
			const run = yield* runOver(pagingHub(page, () => Effect.fail(new HubUnreachable({ message: "socket hang up" }))))
			expect(run).toMatchObject({ _tag: "ReplicationUnavailable", phase: "fetch" })
			expect(["StorageUnreachable", "StorageBusy", "StorageRejected"]).not.toContain(run._tag)
		})
	)

	it.effect.fails("#494: an event the remote serves wrong is ReplicatedEventRejected naming why", () =>
		Effect.gen(function* () {
			const page = served("Mary")
			const tags: Array<string> = []

			// Another payload under the id: it does not hash to it.
			const tampered = yield* runOver(
				pagingHub(page, (id) => Effect.succeed({ ...served("Eve"), id: id as FetchEventResponse["id"] }))
			)
			tags.push(tampered._tag)
			expect(tampered).toMatchObject({
				_tag: "ReplicatedEventRejected",
				streamKey: members.key,
				eventId: page.id,
				reason: new ContentAddressMismatch({ requested: "", computed: "" })._tag,
			})

			// A payload string with U+0000, which has no canonical form.
			const nul = yield* runOver(
				pagingHub(page, (id) =>
					Effect.succeed({ ...page, id: id as FetchEventResponse["id"], payload: { name: "Ma\u0000ry" } })
				)
			)
			tags.push(nul._tag)
			expect(nul).toMatchObject({
				_tag: "ReplicatedEventRejected",
				streamKey: members.key,
				eventId: page.id,
				reason: new PayloadNotCanonical({ reason: "U+0000", path: "/payload/name" })._tag,
			})

			expect(tags).not.toContain("ReplicationIntegrityError")
		})
	)
})
