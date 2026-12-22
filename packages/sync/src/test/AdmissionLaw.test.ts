/**
 * law:access-9, "Admission is exact" (`docs/architecture/authorization.md` §5.9),
 * in its 0.2 form (SEC04):
 *
 * > Nothing a device authored outside its authoring classes or as another actor
 * > is in the hub's store afterwards; nothing outside its write relation or
 * > standing, as of its last acknowledged sync, is in any fold (it is
 * > quarantined), and the device is told; nothing inside them is refused or
 * > quarantined. A device whose actor holds only read access at an anchor gets
 * > no act under that anchor admitted. — Replica simulation with a stale, a
 * > revoked-after-recording and a modified device; in 0.2 against the
 * > application-supplied functions of SEC04.
 *
 * Here, against the application's `standing` given to `Sync.hub`'s `admit`,
 * judged as of the position the hub last acknowledged to each device (its
 * `DeviceLedger` record, by origin). An event outside the standing is
 * quarantined (PR140): held in the hub's quarantine, in no fold, and the
 * device is told as it would be of a backlink to a missing event
 * (`ParentUnavailable`, threat model §4 row 19); the authoring-class, author
 * and write-relation clauses are SEC02's checks (PR138, PR145).
 *
 * The application's grants are positions on the hub: actor `courier` may
 * read a member's loans from the position its grant was recorded at until
 * the position of its revocation. Books are public.
 */
import { describe, expect, it } from "@effect/vitest"
import { Actor } from "causalog"
import { DateTime, Effect, Layer, Option, Result, Schema as S } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { DeviceLedger, QuarantineStore } from "../../../causalog/src/SyncPorts.js"
import { libraryRegistry, BOOK } from "../../../causalog/src/test/libraryFixture.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import { SyncServer, layer as hubServer } from "../hub/SyncServer.js"

import type { Position } from "../../../causalog/src/Position.js"
import type { EventIdBrand } from "causalog"

/** The actor's account: who the application's grants name. */
const accountOf = (actor: Actor.Value): string => actor.principals.account ?? ""

/** One grant: `actor` may read `member`'s loans in `[from, until)`, positions as sequence numbers. */
interface Grant {
	readonly actor: string
	readonly member: string
	readonly from: number
	until?: number
}

const seqOf = (position: Position): number =>
	Option.match(decodePosition(position), { onNone: () => -1, onSome: (envelope) => envelope.seq })

/** A hub over a fresh memory store, judging by `grants`; every `asOf` it is asked at is logged. */
const makeHub = (grants: Array<Grant>, asked: Array<{ readonly actor: string; readonly asOf: number }>) => {
	const admit = Admission.make(libraryRegistry, {
		standing: (actor, asOf) =>
			Effect.sync(() => {
				const at = seqOf(asOf)
				asked.push({ actor: accountOf(actor), asOf: at })
				const members = new Set(
					grants
						.filter((g) => g.actor === accountOf(actor) && g.from <= at && (g.until === undefined || at < g.until))
						.map((g) => g.member)
				)
				return Admission.standing(
					(node) =>
						node.tag === "BookAdded" || members.has(node.id) || node.ancestors.some((id) => members.has(id))
				)
			}),
	})
	return Layer.fresh(hubServer({ admit, receive: Receive.everything, backupSafe: BackupSafe.atHead })).pipe(
		Layer.provideMerge(Memory.layer(libraryRegistry))
	)
}

/** Records something on the hub (a member or a book), returning its id and the head after it. */
const onHub = (tag: "MemberRegistered" | "BookAdded", payload: object) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const { ids } = yield* store.append(
			DraftEventChain.create(libraryRegistry).add("e", { tag, payload, backlinks: {} } as never)
		)
		const head = yield* (yield* Sequenced).head.current
		return { id: String(ids.e), head }
	})

const wireChain = (
	origin: string,
	now: DateTime.Utc,
	event: { readonly tag: string; readonly payload: object; readonly backlinks: Record<string, string> }
) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin,
		createdAt: DateTime.formatIso(now),
		events: [
			{
				id: toWireEventId(
					hashEvent({ tag: event.tag, payload: event.payload, occurredAt: now, backlinks: event.backlinks } as never)
				),
				tag: event.tag,
				payload: event.payload,
				backlinks: event.backlinks,
				occurredAt: DateTime.formatIso(now),
			},
		],
	})

/** A device's loan of `book` to `member`. */
const loan = (origin: string, now: DateTime.Utc, book: string, member: string) =>
	wireChain(origin, now, {
		tag: "BookLoaned",
		payload: {},
		backlinks: { book: toWireEventId(book as EventIdBrand), member: toWireEventId(member as EventIdBrand) },
	})

/** A device's own new member: a root, inside every standing; pushing it is a sync the hub acknowledges. */
const ownMember = (origin: string, now: DateTime.Utc, name: string) =>
	wireChain(origin, now, { tag: "MemberRegistered", payload: { name }, backlinks: {} })

const courier = { actor: Actor.test(undefined, { principals: { account: "courier" } }) as Actor.Value }

/** The verdicts of a chain's outcome: each event's, or the chain's error tag when it failed whole. */
const verdictsOf = (result: Result.Result<{ readonly verdicts: ReadonlyArray<{ readonly verdict: string }> }, { readonly _tag: string }>) =>
	Result.isSuccess(result) ? result.success.verdicts.map((v) => v.verdict) : [result.failure._tag]

/**
 * Pushes one chain as the courier; its verdicts, whether the hub now holds
 * its event in its log, and whether it holds it in its quarantine.
 */
const push = (chain: ReturnType<typeof wireChain>, origin: string) =>
	Effect.gen(function* () {
		const [outcome] = yield* (yield* SyncServer).processBatch({ chains: [chain], origin }, courier)
		const held = yield* (yield* SyncServer).holdsAll(chain.events.map((e) => e.id))
		const quarantined = Option.isSome(yield* (yield* QuarantineStore).get(chain.events[0]!.id))
		return { result: outcome!.result, verdicts: verdictsOf(outcome!.result), held, quarantined }
	})

const later = (now: DateTime.Utc, seconds: number) => DateTime.add(now, { seconds })

describe("law:access-9, 0.2 form: admission is exact against the application's standing (SEC04)", () => {
	it.effect("a stale device is judged as of its last acknowledged sync, not the hub's head", () => {
		const grants: Array<Grant> = []
		const asked: Array<{ readonly actor: string; readonly asOf: number }> = []
		return Effect.gen(function* () {
			const now = yield* DateTime.now
			const book = yield* onHub("BookAdded", BOOK)

			// The device syncs: the hub acknowledges its own member at position p0.
			const synced = yield* push(ownMember("phone-stale", now, "Courier"), "phone-stale")
			expect(Result.isSuccess(synced.result)).toBe(true)
			const p0 = Option.getOrThrow(yield* (yield* DeviceLedger).device("phone-stale")).sequence

			// After it, the hub grants the courier a member it had never seen.
			const member = yield* onHub("MemberRegistered", { name: "Granted later" })
			grants.push({ actor: "courier", member: member.id, from: member.head })

			// The stale device records a loan of that member without having synced:
			// as of p0 the member is outside its standing. Quarantined, told, in no fold.
			const early = yield* push(loan("phone-stale", later(now, 1), book.id, member.id), "phone-stale")
			expect(early.verdicts).toEqual(["ParentUnavailable"])
			expect(early.held).toBe(false)
			expect(early.quarantined).toBe(true)
			expect(asked.at(-1)).toEqual({ actor: "courier", asOf: p0 })

			// Once the device has synced past the grant, the same act is inside: admitted.
			yield* push(ownMember("phone-stale", later(now, 2), "Courier again"), "phone-stale")
			const again = yield* push(loan("phone-stale", later(now, 3), book.id, member.id), "phone-stale")
			expect(again.verdicts).toEqual(["admitted"])
			expect(again.held).toBe(true)
			expect(asked.at(-1)!.asOf).toBeGreaterThanOrEqual(member.head)
		}).pipe(Effect.provide(makeHub(grants, asked)))
	})

	it.effect("a grant revoked after the device recorded does not refuse what it recorded before (AC32)", () => {
		const grants: Array<Grant> = []
		const asked: Array<{ readonly actor: string; readonly asOf: number }> = []
		return Effect.gen(function* () {
			const now = yield* DateTime.now
			const book = yield* onHub("BookAdded", BOOK)
			const member = yield* onHub("MemberRegistered", { name: "Assigned" })
			const grant: Grant = { actor: "courier", member: member.id, from: member.head }
			grants.push(grant)

			// Two devices of the courier sync while the grant holds.
			yield* push(ownMember("phone-offline", now, "A"), "phone-offline")
			yield* push(ownMember("phone-online", now, "B"), "phone-online")

			// The hub revokes the grant; one device hears of it (it syncs after the
			// revocation), the other is offline and records a loan meanwhile.
			const revocation = yield* onHub("MemberRegistered", { name: "the revocation's position" })
			grant.until = revocation.head
			yield* push(ownMember("phone-online", later(now, 1), "B again"), "phone-online")

			// The offline device's loan was recorded before it could hear: admitted.
			const recorded = yield* push(loan("phone-offline", later(now, 2), book.id, member.id), "phone-offline")
			expect(recorded.verdicts).toEqual(["admitted"])
			expect(recorded.held).toBe(true)
			expect(asked.at(-1)!.asOf).toBeLessThan(revocation.head)

			// The device that synced after the revocation is judged after it: quarantined.
			const afterwards = yield* push(loan("phone-online", later(now, 3), book.id, member.id), "phone-online")
			expect(afterwards.verdicts).toEqual(["ParentUnavailable"])
			expect(afterwards.held).toBe(false)
			expect(afterwards.quarantined).toBe(true)
		}).pipe(Effect.provide(makeHub(grants, asked)))
	})

	it.effect("a modified device gets nothing outside its standing admitted, whatever its request claims", () => {
		const grants: Array<Grant> = []
		const asked: Array<{ readonly actor: string; readonly asOf: number }> = []
		return Effect.gen(function* () {
			const now = yield* DateTime.now
			const book = yield* onHub("BookAdded", BOOK)
			const mine = yield* onHub("MemberRegistered", { name: "Mine" })
			const theirs = yield* onHub("MemberRegistered", { name: "Someone else's" })
			grants.push({ actor: "courier", member: mine.id, from: mine.head })
			grants.push({ actor: "dispatcher", member: theirs.id, from: theirs.head })
			yield* push(ownMember("phone-modified", now, "M"), "phone-modified")
			const acknowledged = Option.getOrThrow(yield* (yield* DeviceLedger).device("phone-modified")).sequence

			// A loan of a member only another actor may read, in a request that
			// claims a later position and another actor in its metadata:
			// quarantined, judged for the authenticated actor as of the hub's own
			// record.
			const server = yield* SyncServer
			const forged = loan("phone-modified", later(now, 1), book.id, theirs.id)
			const [outcome] = yield* server.processBatch(
				{
					chains: [forged],
					origin: "phone-modified",
					authzMetadata: { asOf: "999", actor: "dispatcher" },
				} as never,
				courier
			)
			expect(verdictsOf(outcome!.result)).toEqual(["ParentUnavailable"])
			expect(yield* server.holdsAll(forged.events.map((e) => e.id))).toBe(false)
			expect(asked.at(-1)).toEqual({ actor: "courier", asOf: acknowledged })

			// Its loan of its own member is inside: admitted, not quarantined.
			const own = yield* push(loan("phone-modified", later(now, 2), book.id, mine.id), "phone-modified")
			expect(own.verdicts).toEqual(["admitted"])
			expect(own.quarantined).toBe(false)
			expect(own.held).toBe(true)
		}).pipe(Effect.provide(makeHub(grants, asked)))
	})

	it.effect("a backlink into the same submission is inside the standing", () => {
		const grants: Array<Grant> = []
		return Effect.gen(function* () {
			const now = yield* DateTime.now
			const book = yield* onHub("BookAdded", BOOK)
			// The device registers a member and loans it in one batch, as two
			// chains: the loan's member is in the submission, not in the standing.
			const member = ownMember("phone-new", now, "Registered here")
			const memberId = member.events[0]!.id
			const outcomes = yield* (yield* SyncServer).processBatch(
				{ chains: [member, loan("phone-new", later(now, 1), book.id, memberId)], origin: "phone-new" },
				courier
			)
			expect(outcomes.map((o) => verdictsOf(o.result))).toEqual([["admitted"], ["admitted"]])
		}).pipe(Effect.provide(makeHub(grants, [])))
	})

	it.effect("a hub with the application's functions admits nothing for a caller it was not given", () =>
		Effect.gen(function* () {
			const now = yield* DateTime.now
			const chain = ownMember("phone-anonymous", now, "Nobody")
			const [outcome] = yield* (yield* SyncServer).processBatch({ chains: [chain], origin: "phone-anonymous" })
			expect(Result.isFailure(outcome!.result) && outcome!.result.failure._tag).toBe("AuthorizationError")
			expect(Option.isNone(yield* (yield* DeviceLedger).device("phone-anonymous"))).toBe(true)
		}).pipe(Effect.provide(makeHub([], [])))
	)
})
