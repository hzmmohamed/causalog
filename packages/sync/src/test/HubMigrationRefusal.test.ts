/**
 * The hub and a held event whose read-time backlink migration fails (B-2): admission reads what it holds,
 * and a read the migration refuses is the store's refusal of that chain alone. The rest of the batch is
 * judged as ever, so a device resending an old event does not lose the chains sent with it.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Result, Schema as S } from "effect"

import { WireChainSchema } from "../protocol/WireChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { SyncServer } from "../hub/SyncServer.js"

import type { EventChain } from "../../../causalog/src/EventChain.js"
import { trustedServer } from "./trustedServer.js"
import type { ChainOutcome } from "../hub/SyncServer.js"

/** Whether the shelf list the migration reads is gone: it is there when the return is first admitted. */
let shelfListGone = false

const registry = Registry.define({
	Library: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"], authoring: "device" },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		BookReturned: { payload: { note: S.String }, backlinks: { copy: "BookAdded" }, oneFactPer: ["note"], authoring: "device" },
	},
}).addBacklink("BookReturned", {
	key: "book",
	target: "BookAdded",
	required: true,
	migrate: (event) =>
		shelfListGone ? Effect.fail(new Error("the shelf list is gone")) : Effect.succeed(event.backlinks.copy),
})

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const iso = DateTime.formatIso(at)
type WireId = ReturnType<typeof toWireEventId>

const event = (tag: string, payload: unknown, backlinks: Record<string, WireId> = {}) => ({
	id: toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks })),
	tag,
	payload,
	backlinks,
	occurredAt: iso,
})

const chainOf = (...events: ReadonlyArray<ReturnType<typeof event>>): EventChain =>
	S.decodeSync(WireChainSchema)({ chainId: crypto.randomUUID(), origin: "phone-1", createdAt: iso, events })

const book = event("BookAdded", { title: "Dune" })
/** Recorded before `book` was added to returns: it names the copy only. */
const oldReturn = event("BookReturned", { note: "worn" }, { copy: book.id })
const member = event("MemberRegistered", { name: "ada" })

const hubLayer = () => Layer.fresh(trustedServer).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))

const verdicts = (outcomes: ReadonlyArray<ChainOutcome>) =>
	outcomes.map((o) => (Result.isSuccess(o.result) ? "admitted" : o.result.failure._tag))

describe("the hub and a held event whose migration fails (B-2)", () => {
	it.effect("refuses the resent event's chain alone; the batch's other chains are admitted", () =>
		Effect.gen(function* () {
			shelfListGone = false
			const hub = yield* SyncServer
			const first = yield* hub.processBatch({ chains: [chainOf(book, oldReturn)], origin: "phone-1" })
			expect(verdicts(first)).toEqual(["admitted"])

			shelfListGone = true
			const outcomes = yield* hub.processBatch({ chains: [chainOf(oldReturn), chainOf(member)], origin: "phone-1" })
			expect(verdicts(outcomes)).toEqual(["StorageRejected", "admitted"])
		}).pipe(
			Effect.ensuring(Effect.sync(() => (shelfListGone = false))),
			Effect.provide(hubLayer())
		)
	)
})
