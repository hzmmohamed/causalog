/**
 * A device follows the hub's history rewrite (RW02 second half, protocol 4):
 * the hub swaps a rewrite in; a device holding the old events, and an event of
 * its own still pending below a rewritten one, opens a session, sees the hub's
 * alias-map version ahead of its own, fetches the map and applies it, by its
 * own plan when the transform is registered with it and by the hub's events
 * otherwise; it ends with the new events, its old ids resolving, and its
 * pending event rewritten and pushed under its new id.
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Option, Stream } from "effect"

import { AliasTable } from "../../../causalog/src/AliasTable.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { tag as tagFilter } from "../../../causalog/src/Filter.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Rewrite from "../../../causalog/src/Rewrite.js"
import { Hub, SyncQueue } from "../../../causalog/src/SyncPorts.js"
import { aliasRegistry, dropAuthor, seedNotes } from "../../../causalog/src/test/aliasTableContract.js"
import * as Rewrites from "../device/Rewrites.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { SyncServer, layer as hubServer } from "../hub/SyncServer.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import { Actor } from "causalog"
import { inProcess } from "./hubInProcess.js"

import type { RegisteredTransform } from "../device/Rewrites.js"
import { trustedServer } from "./trustedServer.js"

const ORIGIN = "phone"

/** Sends every pending chain of the device to the hub and records it synced; returns the ids sent. */
const pushAll = Effect.gen(function* () {
	const queue = yield* SyncQueue
	const hub = yield* Hub
	const chains = yield* queue.getPendingChains(ORIGIN)
	if (chains.length === 0) return []
	const { results: replies } = yield* hub.submit(chains)
	for (const reply of replies) expect(reply.error).toBeUndefined()
	const ids = chains.flatMap((chain) => chain.events.map((event) => event.id as string))
	yield* queue.recordSyncOutcome(ids, { _tag: "Synced" })
	return ids
})

const heldIds = Effect.gen(function* () {
	const store = yield* EventStore
	const stream = yield* store.query(tagFilter(aliasRegistry, ...(Object.keys(aliasRegistry.events) as Array<never>)), {
		decode: false,
	})
	return [...(yield* Stream.runCollect(stream))].map((event) => event.id as string).sort()
})

/** The hub (a store with its server) and a device (a store, and the hub through the in-process port). */
const setup = Effect.gen(function* () {
	const hub = yield* Layer.build(Layer.fresh(trustedServer).pipe(Layer.provideMerge(Memory.layer(aliasRegistry))))
	const device = yield* Layer.build(Memory.layer(aliasRegistry))
	const port = yield* Layer.build(inProcess(ORIGIN).pipe(Layer.provide(Layer.succeedContext(hub))))
	const onDevice = Context.merge(device, port)
	return { hub, onDevice }
})

/**
 * The device authors the notes and pushes them, then comments on the note the
 * rewrite will change, and keeps the comment pending; the hub swaps the rewrite in.
 */
const scenario = Effect.gen(function* () {
	const { hub, onDevice } = yield* setup
	const ids = yield* Effect.provide(seedNotes, onDevice)
	yield* Effect.provide(pushAll, onDevice)
	const later = yield* Effect.gen(function* () {
		const store = yield* EventStore
		const { ids: added } = yield* store.append(
			DraftEventChain.make(aliasRegistry).add("later", {
				tag: "NoteCommented",
				payload: { text: "later" },
				backlinks: { note: ids.n1 },
			})
		)
		return added.later
	}).pipe(Effect.provide(onDevice))

	const plan = yield* Rewrite.plan(hub, dropAuthor)
	yield* Rewrite.swap(hub, plan, { id: "rewrite-1", appliedAt: 1_000 })
	return { hub, onDevice, ids, later, plan }
})

const followWith = (transforms: ReadonlyArray<RegisteredTransform>, by: Rewrites.FollowedBy) =>
	Effect.scoped(
		Effect.gen(function* () {
			const { hub, onDevice, ids, later, plan } = yield* scenario
			const hubNote = plan.aliases.get(ids.n1)!
			const hubComment = plan.aliases.get(ids.c1)!

			// The hub announces its alias-map version; the device is behind.
			const session = yield* Effect.flatMap(Hub, (h) => h.handshake(handshakeRequest(aliasRegistry, ORIGIN))).pipe(
				Effect.provide(onDevice)
			)
			expect(session.aliasVersion).toBe(1)

			const followed = yield* Rewrites.follow({ transforms, origin: ORIGIN }).pipe(Effect.provide(onDevice))
			expect(followed.hubVersion).toBe(1)
			expect(followed.applied.map((a) => [a.record.id, a.record.transform, a.by])).toEqual([
				["rewrite-1", "DropNoteAuthor", by],
			])

			yield* Effect.gen(function* () {
				const store = yield* EventStore
				// The device holds the hub's new events, under the hub's ids, and its old ids resolve.
				expect(yield* store.getById(ids.n1)).toMatchObject({ id: hubNote, aliasOf: ids.n1 })
				expect(yield* store.getById(ids.c1)).toMatchObject({ id: hubComment, aliasOf: ids.c1 })
				// Its own pending comment was below the rewritten note: rewritten, still pending.
				const comment = yield* store.getById(later, "NoteCommented")
				expect(comment.aliasOf).toBe(later)
				expect(comment.id).not.toBe(later)
				expect(comment.backlinks.note).toBe(hubNote)
				const pending = (yield* (yield* SyncQueue).getPendingChains(ORIGIN)).flatMap((chain) =>
					chain.events.map((event) => event.id as string)
				)
				expect(pending).toEqual([comment.id])
				expect(yield* heldIds).toEqual([ids.project, ids.author, hubNote, hubComment, ids.n2, comment.id].sort())
				expect((yield* (yield* AliasTable).rewrites()).map((record) => record.id)).toEqual(["rewrite-1"])

				// Pushed under its new id: the hub admits it below the hub's new note.
				expect(yield* pushAll).toEqual([comment.id])
				const onHub = yield* Effect.flatMap(EventStore, (h) => h.getById(comment.id, "NoteCommented")).pipe(
					Effect.provide(hub)
				)
				expect(onHub.backlinks.note).toBe(hubNote)

				// A second session finds the device current.
				expect((yield* Rewrites.follow({ transforms })).applied).toEqual([])
			}).pipe(Effect.provide(onDevice))
		})
	)

describe("A device follows the hub's history rewrite (RW02, protocol 4)", () => {
	it.effect("with the transform registered: the device plans it itself and gets the hub's ids", () =>
		followWith([{ transform: dropAuthor }], "transform")
	)

	it.effect("without it: the device takes the hub's events and re-hashes its own below them", () =>
		followWith([], "hub")
	)

	it.effect("with a transform of that name that plans otherwise: the device takes the hub's events", () =>
		followWith(
			[
				{
					transform: Rewrite.transform("DropNoteAuthor", {
						registry: aliasRegistry,
						tags: ["NoteWritten"],
						map: (event) => ({ payload: { text: `${event.payload.text}!` } }),
					}),
				},
			],
			"hub"
		)
	)

	it.effect("a hub with no rewrite announces version 0, and the device does nothing", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { onDevice } = yield* setup
				yield* Effect.provide(seedNotes, onDevice)
				const followed = yield* Rewrites.follow().pipe(Effect.provide(onDevice))
				expect(followed).toEqual({ hubVersion: 0, applied: [] })
				const server = yield* Effect.provide(SyncServer, (yield* setup).hub)
				expect(yield* server.fetchAliases({ after: 0 })).toEqual({ version: 0, rewrites: [] })
				expect(Option.isNone(yield* Effect.flatMap(AliasTable, (a) => a.resolve("x")).pipe(Effect.provide(onDevice)))).toBe(true)
			})
		)
	)

	it.effect("a hub that judges its callers serves only the aliases of events the caller may receive", () =>
		Effect.scoped(
			Effect.gen(function* () {
				// Comments are not this caller's to receive.
				const hub = yield* Layer.build(
					Layer.fresh(
						hubServer({
							admit: Admission.make(aliasRegistry, { standing: () => Effect.succeed(Admission.standing(() => true)) }),
							receive: (_actor, { nodes }) => Effect.succeed(nodes.map((node) => node.tag !== "NoteCommented")),
							backupSafe: BackupSafe.atHead,
						})
					).pipe(Layer.provideMerge(Memory.layer(aliasRegistry)))
				)
				const ids = yield* Effect.provide(seedNotes, hub)
				const plan = yield* Rewrite.plan(hub, dropAuthor)
				yield* Rewrite.swap(hub, plan, { id: "rewrite-1", appliedAt: 1 })
				const server = yield* Effect.provide(SyncServer, hub)
				const caller = { actor: Actor.test(undefined, { principals: { account: "courier" } }) as Actor.Value }
				const served = yield* server.fetchAliases({ after: 0 }, caller)
				expect(served.version).toBe(1)
				expect(served.rewrites[0]!.aliases).toEqual([[ids.n1, plan.aliases.get(ids.n1)]])
				// Without a caller, nothing is served: a judged hub serves no one it cannot name.
				expect((yield* server.fetchAliases({ after: 0 })).rewrites[0]!.aliases).toEqual([])
				// After the hub's version, nothing.
				expect((yield* server.fetchAliases({ after: 1 }, caller)).rewrites).toEqual([])
			})
		)
	)
})
