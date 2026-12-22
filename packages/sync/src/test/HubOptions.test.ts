/**
 * The hub's options as `@causalog/sync/hub` names them (#433, SY-8): what a
 * device may receive as a predicate (`Receive.where`, `Receive.everything`),
 * the backup-safe watermark as a window behind the head (`BackupSafe.behind`,
 * `BackupSafe.atHead`), the entry without the old names, and `Admission.make`
 * refusing a relation the registry does not declare.
 */
import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S } from "effect"

import * as Authentication from "../../../causalog/src/Authentication.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { decodePosition, sequencePosition } from "../../../causalog/src/Position.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { syncAuthentication, syncBearerClient, SyncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import * as Hub from "../hub.js"

import type { Actor, PersistedStorageError } from "../../../causalog/src/index.js"
import type { Position } from "../../../causalog/src/Position.js"

/** The devices' tokens: one authenticated as "ada", one as "bob". */
const provider = Authentication.test({ "token-ada": { subject: "ada" }, "token-bob": { subject: "bob" } })
const auth = syncAuthentication().pipe(Layer.provide(Authentication.layer(provider)))

/**
 * A hub in process over a fresh `Memory.layer(libraryRegistry)`, built as
 * `SyncRpc.test.ts` builds its hub (`Sync.hub`, fresh), called by a device
 * sending `token`.
 */
const hubFor = (options: Parameters<typeof Hub.Sync.hub>[0], token = "token-ada") =>
	Layer.fresh(Hub.Sync.hub(options)).pipe(
		Layer.provideMerge(Memory.layer(libraryRegistry)),
		Layer.provideMerge(auth),
		Layer.provideMerge(syncBearerClient(token)),
		Layer.provideMerge(SyncProtocolClient)
	)

/** Admission that admits every event: the library registry declares no write relations. */
const admitAll = () =>
	Hub.Admission.make(libraryRegistry, { standing: () => Effect.succeed(Hub.Admission.everything) })

/** 3 BookAdded and 2 MemberRegistered events on the hub's store, as wire ids. */
const seedFive = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("b1", { tag: "BookAdded", payload: { title: "One", isbn: "978-0000000001" }, backlinks: {} })
			.add("b2", { tag: "BookAdded", payload: { title: "Two", isbn: "978-0000000002" }, backlinks: {} })
			.add("b3", { tag: "BookAdded", payload: { title: "Three", isbn: "978-0000000003" }, backlinks: {} })
			.add("m1", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })
			.add("m2", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
	return {
		books: [ids.b1, ids.b2, ids.b3].map(toWireEventId),
		members: [ids.m1, ids.m2].map(toWireEventId),
	}
})

/** What the device is served: a FetchByFilter page of both tags (its ids, sorted), and FetchEvent of the first member. */
const served = Effect.gen(function* () {
	const { books, members } = yield* seedFive
	const client = yield* RpcTest.makeClient(EventSyncRpcs)
	const page = yield* client.FetchByFilter({
		filters: [
			{ eventTag: "BookAdded", payloadPredicate: true, tracesTo: {} },
			{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} },
		],
		limit: 100,
	})
	const member = yield* client.FetchEvent({ eventId: members[0]! }).pipe(
		Effect.map((event) => event.id as string),
		Effect.catchTag("EventNotFoundInRemoteError", (error) => Effect.succeed(error._tag))
	)
	return { page: page.events.map((event) => event.id as string).sort(), member, books, members }
}).pipe(Effect.scoped)

/** A backup-safe watermark as the hub declares it: from the head to a position at or below it. */
type Watermark = (head: Position) => Effect.Effect<Position, PersistedStorageError>

const seqOf = (position: Position): number =>
	Option.match(decodePosition(position), { onNone: () => -1, onSome: (envelope) => envelope.seq })

describe("the hub's options (SY-8)", () => {
	it.effect("#433: Receive.where serves only the events its predicate admits", () =>
		Effect.gen(function* () {
			const atHead = Hub.BackupSafe.atHead
			const bookOnly = Hub.Receive.where((_actor: Actor.Value, node: { readonly tag: string }) => node.tag === "BookAdded")
			const everything = Hub.Receive.everything
			const adaOnly = Hub.Receive.where((actor: Actor.Value) => actor.principals.account === "ada")

			const books = yield* served.pipe(
				Effect.provide(hubFor({ admit: admitAll(), receive: bookOnly, backupSafe: atHead }))
			)
			expect(books.page).toEqual([...books.books].sort())
			expect(books.member).toBe("EventNotFoundInRemoteError")

			const all = yield* served.pipe(Effect.provide(hubFor({ admit: admitAll(), receive: everything, backupSafe: atHead })))
			expect(all.page).toEqual([...all.books, ...all.members].sort())
			expect(all.member).toBe(all.members[0])

			const ada = yield* served.pipe(
				Effect.provide(hubFor({ admit: admitAll(), receive: adaOnly, backupSafe: atHead }, "token-ada"))
			)
			expect(ada.page).toEqual([...ada.books, ...ada.members].sort())
			const bob = yield* served.pipe(
				Effect.provide(hubFor({ admit: admitAll(), receive: adaOnly, backupSafe: atHead }, "token-bob"))
			)
			expect(bob.page).toEqual([])
		})
	)

	it.effect("#433: BackupSafe.behind counts events behind the head", () =>
		Effect.gen(function* () {
			const ten: Watermark = Hub.BackupSafe.behind({ events: 10 })
			const none: Watermark = Hub.BackupSafe.behind({ events: 0 })
			const atHead: Watermark = Hub.BackupSafe.atHead
			const two: Watermark = Hub.BackupSafe.behind({ events: 2 })
			const everything = Hub.Receive.everything

			expect(yield* ten(sequencePosition(25))).toBe(sequencePosition(15))
			expect(yield* ten(sequencePosition(4))).toBe(sequencePosition(0))
			expect(yield* none(sequencePosition(7))).toBe(sequencePosition(7))
			expect(yield* atHead(sequencePosition(9))).toBe(sequencePosition(9))

			const { backupSafe, third } = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const first = yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add({ tag: "MemberRegistered", payload: { name: "One" }, backlinks: {} })
						.add({ tag: "MemberRegistered", payload: { name: "Two" }, backlinks: {} })
						.add({ tag: "MemberRegistered", payload: { name: "Three" }, backlinks: {} })
				)
				yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add({ tag: "MemberRegistered", payload: { name: "Four" }, backlinks: {} })
						.add({ tag: "MemberRegistered", payload: { name: "Five" }, backlinks: {} })
				)
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const answer = yield* client.Handshake(handshakeRequest(libraryRegistry, "phone-1"))
				// The first chain's position is past its last event: the third event's.
				return { backupSafe: answer.backupSafe, third: first.position }
			}).pipe(
				Effect.scoped,
				Effect.provide(hubFor({ admit: admitAll(), receive: everything, backupSafe: two }))
			)
			expect(seqOf(third)).toBe(3)
			expect(backupSafe).toBeDefined()
			expect(seqOf(backupSafe ?? sequencePosition(-1))).toBe(seqOf(third))
		})
	)

	it("#433: the hub's entry has Receive and BackupSafe, and not the old names", async () => {
		const hub = await import("../hub.js")
		expect(Object.keys(hub)).toEqual(expect.arrayContaining(["Receive", "BackupSafe"]))
		const server = Object.keys(hub.SyncServer)
		expect(server).not.toContain("backupSafeBehind")
		expect(server).not.toContain("backupSafeAtHead")
		expect(server).toContain("layerTrusted")
		const admission = Object.keys(hub.Admission)
		expect(admission).not.toContain("receiveAll")
		expect(admission).toEqual(expect.arrayContaining(["make", "everything"]))
	})

	it.effect("#433: Receive.where's predicate sees the RPC serving the event (via)", () =>
		Effect.gen(function* () {
			// Admits through FetchByFilter only: the page holds every event, and FetchEvent answers not found.
			const pagesOnly = Hub.Receive.where((_actor: Actor.Value, _node, via) => via === "FetchByFilter")
			const pages = yield* served.pipe(
				Effect.provide(hubFor({ admit: admitAll(), receive: pagesOnly, backupSafe: Hub.BackupSafe.atHead }))
			)
			expect(pages.page).toEqual([...pages.books, ...pages.members].sort())
			expect(pages.member).toBe("EventNotFoundInRemoteError")

			// The other way round: FetchEvent serves the event, and the page is empty.
			const byIdOnly = Hub.Receive.where((_actor: Actor.Value, _node, via) => via === "FetchEvent")
			const byId = yield* served.pipe(
				Effect.provide(hubFor({ admit: admitAll(), receive: byIdOnly, backupSafe: Hub.BackupSafe.atHead }))
			)
			expect(byId.page).toEqual([])
			expect(byId.member).toBe(byId.members[0])
		})
	)

	/** A registry whose device tag Scan declares the relation `isTheCourier` at its `shift`, a ShiftStarted. */
	const couriers = Registry.define({
		Fleet: {
			ShiftStarted: { payload: { day: S.String }, oneFactPer: ["day"] },
			Scan: {
				payload: {},
				backlinks: { shift: "ShiftStarted" },
				oneFactPer: "occurrence",
				authoring: { device: { relation: "isTheCourier", at: "shift" } },
			},
		},
	})
	const holds = () => Effect.succeed(true)
	const standing = () => Effect.succeed(Hub.Admission.everything)
	/** `Admission.make` over `relations`, cast so it compiles both before and after the relations are typed. */
	const admitWith = (relations: Record<string, () => Effect.Effect<boolean>> | undefined) => () =>
		Hub.Admission.make(couriers, { ...(relations === undefined ? {} : { relations }), standing } as never)
	/** The name, quoted (`"x"`, `'x'` or `` `x` ``), as an error names a relation. */
	const naming = (name: string) => new RegExp(`["'\`]${name}["'\`]`)

	it("#433: Admission.make refuses a relation the registry does not declare", () => {
		expect(admitWith({ isTheCourier: holds, nope: holds })).toThrow(naming("nope"))
		expect(admitWith({ isTheCourier: holds })).not.toThrow()
		expect(admitWith(undefined)).toThrow(naming("isTheCourier"))

		const extras = admitWith({ isTheCourier: holds, a: holds, b: holds })
		expect(extras).toThrow(naming("a"))
		expect(extras).toThrow(naming("b"))
	})
})
