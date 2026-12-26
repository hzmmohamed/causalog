/**
 * The migrator's failures, one per branch: what a read-time backlink migration
 * fails with when the event, its ancestors or the migrate's answer are not what
 * it needs. The migrator reads ancestors through `fetchRaw`, so each case
 * scripts what the store hands it, including what no built-in store hands it: an
 * ancestor of a tag this registry no longer declares.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"

import { makeBacklinkMigrator, type SourceEvent } from "../BacklinkMigration.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import * as Registry from "../Registry.js"
import { EventNotFound } from "../StoreErrors.js"

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")

const node = (tag: string, payload: unknown, parents: Record<string, string> = {}, ancestors: ReadonlyArray<string> = []) => {
	const id = String(toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks: parents as never })))
	return { id, tag, encodedPayload: payload, parents, occurredAt: at, ancestors } satisfies SourceEvent
}

const base = Registry.define({
	Library: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"], authoring: "device" },
		MemberJoined: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		LoanOpened: { payload: { note: S.String }, backlinks: { book: "BookAdded" }, oneFactPer: ["note"], authoring: "device" },
	},
})

const book = node("BookAdded", { title: "Dune" })
const loan = node("LoanOpened", { note: "first" }, { book: book.id }, [book.id])

/** A store holding `held`, by id. */
const fetchFrom =
	(...held: ReadonlyArray<SourceEvent>) =>
	(id: string) => {
		const found = held.find((event) => event.id === id)
		return found === undefined ? Effect.fail(new EventNotFound({ id })) : Effect.succeed(found as never)
	}

/** A registry whose loans gained a required `member` backlink derived by `migrate`. */
const withMember = (migrate: (event: { readonly follow: Record<string, Effect.Effect<{ readonly id: string }, unknown>> }) => Effect.Effect<string, unknown>) =>
	base.addBacklink("LoanOpened", {
		key: "member",
		target: "MemberJoined",
		required: true,
		migrate: migrate as never,
	})

/** The failure of deriving `pending`'s added backlinks against a store holding `held`. */
const failureOf = (
	registry: ReturnType<typeof withMember>,
	pending: ReadonlyArray<SourceEvent>,
	...held: ReadonlyArray<SourceEvent>
) =>
	Effect.gen(function* () {
		const migrator = yield* makeBacklinkMigrator(registry, { fetchRaw: fetchFrom(...held) })
		return yield* migrator.derivePending(pending).pipe(Effect.flip)
	})

describe("a read-time backlink migration's failures", () => {
	it.effect("an answer in the causal past of the wrong tag is BacklinkMigrationAnswerRejected { reason: wrongTag }", () =>
		Effect.gen(function* () {
			const failure = yield* failureOf(withMember(() => Effect.succeed(book.id)), [loan], book)
			expect(failure).toMatchObject({
				_tag: "BacklinkMigrationAnswerRejected",
				reason: "wrongTag",
				eventId: loan.id,
				tag: "LoanOpened",
				key: "member",
				answer: book.id,
			})
		})
	)

	it.effect("a required backlink the stored event lacks is BacklinkMissing, without rev or requiredFrom", () =>
		Effect.gen(function* () {
			const bookless = node("LoanOpened", { note: "bookless" })
			const failure = yield* failureOf(withMember((event) => Effect.map(event.follow.book!, (b) => b.id)), [bookless])
			expect(failure).toMatchObject({ _tag: "BacklinkMissing", eventTag: "LoanOpened", backlinkKey: "book" })
			expect(failure).not.toHaveProperty("rev")
			expect(String(failure.message)).toBe('LoanOpened lacks its required backlink "book"')
		})
	)

	it.effect("an ancestor the store lacks is CausalParentMissing, passed on by the migrate unwrapped", () =>
		Effect.gen(function* () {
			const failure = yield* failureOf(withMember((event) => Effect.map(event.follow.book!, (b) => b.id)), [loan])
			expect(failure).toMatchObject({ _tag: "CausalParentMissing", id: book.id, tag: "LoanOpened", backlink: "book" })
		})
	)

	it.effect("an ancestor of a tag the registry no longer declares is StoredTagUndeclared", () =>
		Effect.gen(function* () {
			// No built-in store hands the migrator such an ancestor: their reads die first with
			// StoredPayloadUndecodable (UNKNOWN_TAG). A `fetchRaw` that did would get this.
			const retired = { ...book, tag: "BookRetired" }
			const failure = yield* failureOf(withMember((event) => Effect.map(event.follow.book!, (b) => b.id)), [loan], retired)
			expect(failure).toMatchObject({ _tag: "StoredTagUndeclared", eventId: book.id, tag: "BookRetired" })
		})
	)

	it.effect("a migrate's own failure is BacklinkMigrationThrew, with its message as the detail", () =>
		Effect.gen(function* () {
			const failure = yield* failureOf(withMember(() => Effect.fail(new Error("no member list"))), [loan], book)
			expect(failure).toMatchObject({
				_tag: "BacklinkMigrationThrew",
				eventId: loan.id,
				tag: "LoanOpened",
				key: "member",
				detail: "no member list",
			})
		})
	)
})
