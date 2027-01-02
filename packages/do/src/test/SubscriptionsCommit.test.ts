/**
 * `Subscriptions.make`: a commit of several events reaches a caught-up socket as one message, whether it was an append
 * or a device's batch (`insertReplicatedEvents`). The store moves its head once per stored event; the bridge sends up
 * to the head as it is when it runs, so the later moves of one commit find every socket already sent.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S, Scope } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox } from "causalog/sync-ports"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { FetchEventResponse } from "causalog/sync-ports"

const library = Registry.define({
	Library: {
		BookAdded: { payload: { n: S.Number }, oneFactPer: ["n"] },
		MemberJoined: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})
const kit = Model.kit(library)

/** The object's end of one socket: every message it was sent. */
const socket = () => {
	const sent: Array<string> = []
	let attachment: unknown = null
	const end: Do.Subscriptions.ObjectSocket = {
		send: (message) => Effect.sync(() => void sent.push(message)),
		close: () => Effect.void,
		serializeAttachment: (value) => {
			attachment = structuredClone(value)
		},
		deserializeAttachment: <T>() => (attachment === null ? null : (structuredClone(attachment) as T)),
	}
	return { end, sent }
}

const eventsIn = (message: string): number => {
	const parsed = JSON.parse(message) as { readonly events?: ReadonlyArray<unknown> }
	return parsed.events?.length ?? 0
}

/** A book from a device, its id its content address. */
const bookFromDevice = (n: number): FetchEventResponse => {
	const occurredAt = DateTime.makeUnsafe(Date.UTC(2027, 0, 1) + n)
	const payload = { n }
	const id = hashEvent({ tag: "BookAdded", payload, occurredAt, backlinks: {} })
	return { id, tag: "BookAdded", payload, backlinks: {}, occurredAt, persistedAt: occurredAt } as FetchEventResponse
}

/** Waits on the live clock until `condition` holds, at most 5 seconds; then 50 ms more, for any later message. */
const settled = (condition: () => boolean) =>
	Effect.promise(async () => {
		const until = Date.now() + 5_000
		while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2))
		await new Promise((resolve) => setTimeout(resolve, 50))
	})

/** A unit with one caught-up socket of `BookAdded`s; the socket's messages from then on. */
const caughtUp = Effect.gen(function* () {
	const storage = yield* Effect.acquireRelease(
		Effect.sync(() => DurableObjectStorage.make()),
		(s) => Effect.sync(() => s.close())
	)
	const unit = yield* Layer.buildWithScope(Do.UnitStore.layer(library, { storage }), yield* Scope.Scope)
	const one = socket()
	const bridge = yield* Do.Subscriptions.make(library, {
		sockets: { accept: () => Effect.succeed([new Response(null), one.end] as const), all: () => Effect.succeed([one.end]) },
		filter: () => Effect.succeed(kit.Filter.tag("BookAdded")),
	}).pipe(Effect.provide(unit))
	yield* bridge.fetch(new Request("http://library.test/live", { headers: { upgrade: "websocket" } }))
	yield* bridge.message(one.end, JSON.stringify({ v: 1, type: "more" }))
	expect(one.sent.map(eventsIn)).toEqual([0])
	one.sent.length = 0
	return { unit, sent: one.sent }
})

describe("Subscriptions.make: one message a commit", () => {
	it("a commit of three events reaches a caught-up socket as one message", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { unit, sent } = yield* caughtUp
					yield* Effect.flatMap(EventStore, (store) =>
						store.append(
							DraftEventChain.make(library)
								.add({ tag: "BookAdded", payload: { n: 1 }, backlinks: {} })
								.add({ tag: "MemberJoined", payload: { n: 2 }, backlinks: {} })
								.add({ tag: "BookAdded", payload: { n: 3 }, backlinks: {} })
								.add({ tag: "BookAdded", payload: { n: 4 }, backlinks: {} })
						)
					).pipe(Effect.provide(unit))
					yield* settled(() => sent.length > 0)
					expect(sent.map(eventsIn)).toEqual([3])
				})
			)
		))

	it("a device's batch of three events reaches a caught-up socket as one message", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { unit, sent } = yield* caughtUp
					yield* Effect.flatMap(SyncInbox, (inbox) =>
						inbox.insertReplicatedEvents([bookFromDevice(1), bookFromDevice(2), bookFromDevice(3)])
					).pipe(Effect.provide(unit))
					yield* settled(() => sent.length > 0)
					expect(sent.map(eventsIn)).toEqual([3])
				})
			)
		))
})
