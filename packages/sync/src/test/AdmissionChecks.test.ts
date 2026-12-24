/**
 * Admission's checks and budgets on the hub (SEC02, second half;
 * `docs/architecture/threat-model.md` §3, §4 rows 1, 2, 14, 19), one test per
 * row of §3 in scope (the authoring-class and author rows are
 * `SyncAuthorship.test.ts`'s; standing as of the acknowledged sync,
 * `AdmissionLaw.test.ts`'s):
 *
 * - anonymous: refused whole;
 * - budgets: events a chain, depth inside a chain, events waiting on a
 *   missing parent, bytes: refused whole, naming the budget;
 * - parents held: a missing parent is `ParentUnavailable`;
 * - path agreements: `PathAgreementFailed`;
 * - write relation at its anchor, as of the device's last acknowledged sync:
 *   quarantined, and a revocation after it does not count (AC32);
 * - standing: a backlink the author cannot read is answered as a missing one
 *   (row 19), and held in the quarantine.
 */
import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Actor, Unauthenticated } from "causalog"
import { DateTime, Effect, Layer, Option, Result, Schema as S } from "effect"

import * as Authentication from "../../../causalog/src/Authentication.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { ChainResultSchema, ParentUnavailable, PathAgreementFailed, QuarantineStore } from "../../../causalog/src/SyncPorts.js"
import { ADMISSION_BUDGETS, isRetryable } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { syncAuthentication, syncBearerClient, SyncProtocolClient, syncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import { chainResult, EventSyncHandlers } from "../hub/SyncRpcServer.js"
import { SyncServer, SyncServerLive, layer as hubServer } from "../hub/SyncServer.js"

import type { Position } from "../../../causalog/src/Position.js"
import type { SubmitBatchRequest } from "../protocol/SyncProtocol.js"

// ============================================================================
// A courier fleet: the hub assigns parcels; a courier's phone records shifts,
// scans and location pings.
// ============================================================================

const registry = Registry.define({
	Fleet: {
		CourierAdded: { payload: { name: S.String }, oneFactPer: ["name"] },
		AssignmentMade: { payload: { parcel: S.String }, backlinks: { courier: "CourierAdded" }, oneFactPer: ["parcel"] },
		// A shift is the courier's own: the relation `self` at its courier.
		ShiftStarted: {
			payload: { day: S.String.check(S.isMaxLength(10)) },
			backlinks: { courier: "CourierAdded" },
			oneFactPer: ["day", "courier"],
			authoring: { device: { relation: "self", at: "courier" } },
		},
		// A scan needs its assignment's courier (`assignedCourier` at the
		// assignment), and the assignment and the shift name the same courier.
		ParcelScanned: {
			payload: {},
			backlinks: { assignment: "AssignmentMade", shift: "ShiftStarted" },
			oneFactPer: "occurrence",
			authoring: { device: { relation: "assignedCourier", at: "assignment" } },
		},
		LocationPinged: {
			payload: {},
			backlinks: { shift: "ShiftStarted" },
			oneFactPer: "occurrence",
			authoring: { device: { relation: "ownShift", at: "shift" } },
		},
	},
}).agree("ParcelScanned", (path, same) => [same(path.assignment.courier, path.shift.courier)])

const seqOf = (position: Position): number =>
	Option.match(decodePosition(position), { onNone: () => -1, onSome: (envelope) => envelope.seq })

/** The courier's event id by name, filled as the hub records them. */
const couriers = new Map<string, string>()
/** An assignment the application lets its courier scan from position `from` until `until`. */
interface Grant {
	readonly assignment: string
	readonly from: number
	until?: number
}

const accountOf = (actor: Actor.Value) => actor.principals.account ?? ""
const as = (name: string) => ({ actor: Actor.test(undefined, { principals: { account: name } }) as Actor.Value })

/** The hub: write relations from `grants`, standing everything but `hidden`; `asked` logs each relation lookup. */
const makeHub = (
	grants: Array<Grant>,
	hidden: Set<string>,
	asked: Array<string>,
	budgets?: Partial<Admission.Budgets>
) => {
	const admit = Admission.make(registry, {
		relations: {
			self: (actor, anchor) => Effect.sync(() => couriers.get(accountOf(actor)) === anchor),
			assignedCourier: (actor, anchor, asOf) =>
				Effect.sync(() => {
					asked.push(`assignedCourier ${accountOf(actor)} ${anchor}`)
					const at = seqOf(asOf)
					return grants.some((g) => g.assignment === anchor && g.from <= at && (g.until === undefined || at < g.until))
				}),
			ownShift: (actor, anchor) =>
				Effect.sync(() => {
					asked.push(`ownShift ${accountOf(actor)} ${anchor}`)
					return false
				}),
		},
		standing: () => Effect.succeed(Admission.standing((node) => !hidden.has(node.id))),
		...(budgets === undefined ? {} : { budgets }),
	})
	return Layer.fresh(hubServer({ admit, receive: Receive.everything, backupSafe: BackupSafe.atHead })).pipe(
		Layer.provideMerge(Memory.layer(registry))
	)
}

/** Records an event on the hub itself; its id and the head after it. */
const onHub = (tag: string, payload: object, backlinks: Record<string, string> = {}) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const { ids } = yield* store.append(
			DraftEventChain.create(registry).add("e", { tag, payload, backlinks } as never)
		)
		return { id: toWireEventId(ids.e), head: yield* (yield* Sequenced).head.current }
	})

/** The two couriers and an assignment for each, recorded on the hub. */
const seedFleet = Effect.gen(function* () {
	const ana = yield* onHub("CourierAdded", { name: "ana" })
	const bo = yield* onHub("CourierAdded", { name: "bo" })
	couriers.set("ana", ana.id)
	couriers.set("bo", bo.id)
	const anaParcel = yield* onHub("AssignmentMade", { parcel: "p-ana" }, { courier: ana.id })
	const boParcel = yield* onHub("AssignmentMade", { parcel: "p-bo" }, { courier: bo.id })
	return { ana: ana.id, bo: bo.id, anaParcel, boParcel }
})

type Draft = { readonly tag: string; readonly payload: object; readonly backlinks: Record<string, string> }

/** A wire event of `draft` at `at`. */
const wireEvent = (draft: Draft, at: DateTime.Utc) => ({
	id: toWireEventId(hashEvent({ ...draft, occurredAt: at } as never)),
	tag: draft.tag,
	payload: draft.payload,
	backlinks: draft.backlinks,
	occurredAt: DateTime.formatIso(at),
})

/** A chain of `drafts`, each a second after the one before; `link` may backlink an earlier event by index. */
const chainOf = (origin: string, at: DateTime.Utc, drafts: ReadonlyArray<(ids: ReadonlyArray<string>) => Draft>) => {
	const events: Array<ReturnType<typeof wireEvent>> = []
	drafts.forEach((draft, i) => {
		events.push(wireEvent(draft(events.map((e) => e.id)), DateTime.add(at, { seconds: i })))
	})
	return S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin,
		createdAt: DateTime.formatIso(at),
		events,
	})
}

const shift = (courier: string, day: string) => (): Draft => ({ tag: "ShiftStarted", payload: { day }, backlinks: { courier } })
const scan = (assignment: string, shiftOf: (ids: ReadonlyArray<string>) => string) => (ids: ReadonlyArray<string>): Draft => ({
	tag: "ParcelScanned",
	payload: {},
	backlinks: { assignment, shift: shiftOf(ids) },
})

/** Pushes `chain` as `who` from `origin`: its outcome, its events' wire verdicts, and where the hub holds the first event. */
const push = (chain: ReturnType<typeof chainOf>, who: string, origin = chain.origin) =>
	Effect.gen(function* () {
		const server = yield* SyncServer
		const [outcome] = yield* server.processBatch({ chains: [chain], origin }, as(who))
		const result = outcome!.result
		const quarantined = Option.isSome(yield* (yield* QuarantineStore).get(chain.events.at(-1)!.id))
		const held = yield* server.holdsAll([chain.events.at(-1)!.id])
		return {
			result,
			verdicts: Result.isSuccess(result)
				? result.success.verdicts.map((v) => (v.verdict === "admitted" ? "admitted" : `${v.verdict}: ${v.reason}`))
				: [`failed: ${result.failure._tag}`],
			error: Result.isSuccess(result) ? result.success.refusal : result.failure,
			quarantined,
			held,
		}
	})

// ============================================================================
// Write relation (§3 "Write authority")
// ============================================================================

describe("the write relation a device tag declares, at its anchor, as of the acknowledged sync", () => {
	it.effect("admits a scan whose relation holds; quarantines one whose relation does not, held in no fold", () => {
		const grants: Array<Grant> = []
		const asked: Array<string> = []
		return Effect.gen(function* () {
			const fleet = yield* seedFleet
			grants.push({ assignment: fleet.anaParcel.id, from: 0 })
			const now = yield* DateTime.now
			const own = yield* push(
				chainOf("ana-phone", now, [shift(fleet.ana, "mon"), scan(fleet.anaParcel.id, (ids) => ids[0]!)]),
				"ana"
			)
			expect(own.verdicts).toEqual(["admitted", "admitted"])
			expect(asked).toEqual([`assignedCourier ana ${fleet.anaParcel.id}`])

			// No grant for this assignment: quarantined, never dropped, not stored.
			const other = yield* onHub("AssignmentMade", { parcel: "p-ana-2" }, { courier: fleet.ana })
			const ungranted = yield* push(
				chainOf("ana-phone", now, [shift(fleet.ana, "tue"), scan(other.id, (ids) => ids[0]!)]),
				"ana"
			)
			expect(ungranted.verdicts[0]).toBe("admitted")
			expect(ungranted.verdicts[1]).toMatch(/^quarantined: write relation assignedCourier does not hold for the author at assignment/)
			expect(ungranted.quarantined).toBe(true)
			expect(ungranted.held).toBe(false)
		}).pipe(Effect.provide(makeHub(grants, new Set(), asked)))
	})

	it.effect("a revocation recorded after the device's acknowledged position does not quarantine what it recorded before (AC32)", () => {
		const grants: Array<Grant> = []
		return Effect.gen(function* () {
			const fleet = yield* seedFleet
			const grant: Grant = { assignment: fleet.anaParcel.id, from: 0 }
			grants.push(grant)
			const now = yield* DateTime.now

			// Two of ana's phones sync while the assignment holds.
			yield* push(chainOf("phone-offline", now, [shift(fleet.ana, "mon")]), "ana")
			yield* push(chainOf("phone-online", now, [shift(fleet.ana, "tue")]), "ana")

			// The hub revokes the assignment; one phone syncs after it, the other is offline.
			const revoked = yield* onHub("CourierAdded", { name: "the revocation's position" })
			grant.until = revoked.head
			yield* push(chainOf("phone-online", now, [shift(fleet.ana, "wed")]), "ana")

			// The offline phone's scan, recorded before it could hear: admitted.
			const recorded = yield* push(
				chainOf("phone-offline", DateTime.add(now, { seconds: 10 }), [shift(fleet.ana, "thu"), scan(fleet.anaParcel.id, (ids) => ids[0]!)]),
				"ana"
			)
			expect(recorded.verdicts).toEqual(["admitted", "admitted"])

			// The phone that synced after the revocation: quarantined.
			const afterwards = yield* push(
				chainOf("phone-online", DateTime.add(now, { seconds: 20 }), [shift(fleet.ana, "fri"), scan(fleet.anaParcel.id, (ids) => ids[0]!)]),
				"ana"
			)
			expect(afterwards.verdicts[1]).toMatch(/^quarantined: write relation assignedCourier/)
			expect(afterwards.quarantined).toBe(true)
		}).pipe(Effect.provide(makeHub(grants, new Set(), [])))
	})

	it.effect("judges an anchor sent in the same submission by its own verdict, not the relation", () => {
		const asked: Array<string> = []
		return Effect.gen(function* () {
			const fleet = yield* seedFleet
			const now = yield* DateTime.now
			// A day's pings hang off the shift recorded offline: the shift is ana's
			// own (`self` holds), and the pings follow it without a lookup.
			const pings = Array.from({ length: 5 }, () => (ids: ReadonlyArray<string>): Draft => ({
				tag: "LocationPinged",
				payload: {},
				backlinks: { shift: ids[0]! },
			}))
			const day = yield* push(chainOf("ana-phone", now, [shift(fleet.ana, "mon"), ...pings]), "ana")
			expect(day.verdicts).toEqual(Array(6).fill("admitted"))
			expect(asked).toEqual([])

			// bo's phone claims a shift of ana's: `self` fails, the shift is
			// quarantined, and its pings follow it.
			const claimed = yield* push(chainOf("bo-phone", now, [shift(fleet.ana, "tue"), ...pings]), "bo")
			expect(claimed.verdicts[0]).toMatch(/^quarantined: write relation self/)
			expect(claimed.verdicts.slice(1).every((v) => v.startsWith("quarantined: parent "))).toBe(true)
		}).pipe(Effect.provide(makeHub([], new Set(), asked)))
	})

	it("refuses to compose a hub whose registry declares a relation it is not given", () => {
		expect(() =>
			Admission.make(registry, {
				relations: { self: () => Effect.succeed(true) },
				standing: () => Effect.succeed(Admission.everything),
			} as never)
		).toThrow(/not among `relations`: LocationPinged \(relation "ownShift"\), ParcelScanned \(relation "assignedCourier"\)/)
	})
})

// ============================================================================
// Path agreements, parents held, standing (§3; §4 row 19)
// ============================================================================

describe("the structural checks: path agreements and parents", () => {
	it.effect("refuses a scan whose assignment and shift name different couriers (PathAgreementFailed)", () => {
		const grants: Array<Grant> = []
		return Effect.gen(function* () {
			const fleet = yield* seedFleet
			grants.push({ assignment: fleet.boParcel.id, from: 0 })
			const now = yield* DateTime.now
			// ana's shift, bo's assignment.
			const crossedChain = chainOf("ana-phone", now, [shift(fleet.ana, "mon"), scan(fleet.boParcel.id, (ids) => ids[0]!)])
			const crossed = yield* push(crossedChain, "ana")
			expect(crossed.verdicts).toEqual(["admitted", "refused: PathAgreementFailed"])
			expect(crossed.error).toBeInstanceOf(PathAgreementFailed)
			expect(crossed.error).toMatchObject({ tag: "ParcelScanned", pathA: "assignment.courier", pathB: "shift.courier" })
			expect(crossed.held).toBe(false)
			expect(crossed.quarantined).toBe(false)

			// Against a shift the hub already holds, read from the store: the same.
			const shiftId = crossedChain.events[0]!.id
			const held = yield* push(chainOf("ana-phone", DateTime.add(now, { seconds: 5 }), [scan(fleet.boParcel.id, () => shiftId)]), "ana")
			expect(held.verdicts).toEqual(["failed: PathAgreementFailed"])
		}).pipe(Effect.provide(makeHub(grants, new Set(), [])))
	})

	it.effect("answers a backlink to an event outside the standing as one to a missing event, and holds it (row 19)", () => {
		const grants: Array<Grant> = []
		const hidden = new Set<string>()
		return Effect.gen(function* () {
			const fleet = yield* seedFleet
			grants.push({ assignment: fleet.boParcel.id, from: 0 })
			hidden.add(fleet.boParcel.id)
			const now = yield* DateTime.now
			const missing = toWireEventId(hashEvent({ tag: "AssignmentMade", payload: { parcel: "nowhere" }, occurredAt: now, backlinks: { courier: fleet.bo } } as never))

			const shiftChain = chainOf("bo-phone", now, [shift(fleet.bo, "mon")])
			yield* push(shiftChain, "bo")
			const shiftId = shiftChain.events[0]!.id
			const unreadable = yield* push(chainOf("bo-phone", now, [scan(fleet.boParcel.id, () => shiftId)]), "bo")
			const absent = yield* push(chainOf("bo-phone", now, [scan(missing, () => shiftId)]), "bo")

			// The device is told the same of both.
			expect(unreadable.verdicts).toEqual(["failed: ParentUnavailable"])
			expect(absent.verdicts).toEqual(["failed: ParentUnavailable"])
			expect(unreadable.error).toBeInstanceOf(ParentUnavailable)
			expect(unreadable.error).toMatchObject({ backlinkKey: "assignment", parentId: fleet.boParcel.id })
			expect(absent.error).toMatchObject({ backlinkKey: "assignment", parentId: missing })
			// On the hub, the first is quarantined and the second is not stored.
			expect(unreadable.quarantined).toBe(true)
			expect(absent.quarantined).toBe(false)
			expect(unreadable.held || absent.held).toBe(false)

			// Sent again, the unreadable one is answered as at first.
			const resent = yield* push(chainOf("bo-phone", now, [scan(fleet.boParcel.id, () => shiftId)]), "bo")
			expect(resent.verdicts).toEqual(["failed: ParentUnavailable"])
		}).pipe(Effect.provide(makeHub(grants, hidden, [])))
	})

	it.effect("refuses a submission without an authenticated actor whole (anonymous)", () =>
		Effect.gen(function* () {
			const fleet = yield* seedFleet
			const now = yield* DateTime.now
			const outcomes = yield* (yield* SyncServer).processBatch({
				chains: [chainOf("x", now, [shift(fleet.ana, "mon")]), chainOf("x", now, [shift(fleet.bo, "mon")])],
				origin: "x",
			})
			expect(outcomes.map((o) => (Result.isFailure(o.result) ? o.result.failure._tag : "stored"))).toEqual([
				"AuthorizationError",
				"AuthorizationError",
			])
		}).pipe(Effect.provide(makeHub([], new Set(), [])))
	)
})

// ============================================================================
// Budgets (§3, DR-22)
// ============================================================================

/** A synthetic submission: `chains` of events with ids and backlinks only (the budgets read nothing else). */
const submission = (chains: ReadonlyArray<ReadonlyArray<{ readonly id: string; readonly backlinks: Record<string, string> }>>) =>
	({
		origin: "phone",
		chains: chains.map((events) => ({
			chainId: crypto.randomUUID(),
			origin: "phone",
			createdAt: "2026-12-14T00:00:00.000Z",
			events: events.map((e) => ({ ...e, tag: "LocationPinged", payload: {}, occurredAt: "2026-12-14T00:00:00.000Z" })),
		})),
	}) as unknown as SubmitBatchRequest

describe("admission's budgets (DR-22)", () => {
	it.effect("counts events a chain and depth inside a chain", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			const flat = Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, backlinks: {} }))
			expect(yield* server.overBudget(submission([flat]))).toMatchObject({ budget: "chainEvents", limit: 3, count: 4 })
			const list = Array.from({ length: 3 }, (_, i) => ({ id: `l${i}`, backlinks: (i === 0 ? {} : { prev: `l${i - 1}` }) as Record<string, string> }))
			expect(yield* server.overBudget(submission([list]))).toMatchObject({ budget: "chainDepth", limit: 1, count: 2 })
			expect(yield* server.overBudget(submission([list.slice(0, 2)]))).toBeUndefined()
		}).pipe(Effect.provide(makeHub([], new Set(), [], { chainEvents: 3, chainDepth: 1 })))
	)

	it.effect("counts as parked only events waiting on a parent the hub holds nowhere", () =>
		Effect.gen(function* () {
			const fleet = yield* seedFleet
			const server = yield* SyncServer
			const waiting = (n: number) => Array.from({ length: n }, (_, i) => [{ id: `w${i}`, backlinks: { shift: `missing-${i}` } }])
			expect(yield* server.overBudget(submission(waiting(3)))).toBeUndefined()
			expect(yield* server.overBudget(submission(waiting(4)))).toMatchObject({ budget: "parkedEvents", limit: 3, count: 4 })
			// Parents held by the hub, or sent alongside, park nothing.
			const onHeld = Array.from({ length: 10 }, (_, i) => [{ id: `h${i}`, backlinks: { courier: fleet.ana } }])
			expect(yield* server.overBudget(submission(onHeld))).toBeUndefined()
		}).pipe(Effect.provide(makeHub([], new Set(), [], { parkedEvents: 3 })))
	)

	it.effect("never parks a field day of offline location pings, by DR-22's defaults (owner note)", () =>
		Effect.gen(function* () {
			const fleet = yield* seedFleet
			const server = yield* SyncServer
			// One ping every 5 seconds for 24 hours: 17,280, over the 10,000 budget
			// if they counted. Each its own chain (as devices build them, under the
			// chain budget), hung off a shift the hub holds, or off one sent alongside.
			const day = 24 * 60 * 60 / 5
			expect(day).toBeGreaterThan(ADMISSION_BUDGETS.parkedEvents)
			const shiftHeld = (yield* onHub("CourierAdded", { name: "a held parent" })).id
			const pings = (parent: string) => Array.from({ length: day }, (_, i) => [{ id: `p${i}`, backlinks: { shift: parent } }])
			expect(yield* server.overBudget(submission(pings(shiftHeld)))).toBeUndefined()
			expect(yield* server.overBudget(submission([[{ id: "shift", backlinks: { courier: fleet.ana } }], ...pings("shift")]))).toBeUndefined()
			// Only pings whose parent the hub holds nowhere count.
			expect(yield* server.overBudget(submission(pings("lost-shift")))).toMatchObject({
				budget: "parkedEvents",
				limit: 10_000,
				count: day,
			})
		}).pipe(Effect.provide(makeHub([], new Set(), [])))
	)
})

// ============================================================================
// On the wire: the current version names the budget
// ============================================================================

const rpcHub = (version?: number) =>
	EventSyncHandlers.pipe(
		Layer.provideMerge(SyncServerLive.pipe(Layer.provideMerge(Memory.layer(registry)))),
		Layer.provideMerge(
			syncAuthentication({
				actor: (authenticated) => Authentication.toActor(authenticated, { principals: ({ subject }) => ({ account: subject.id }) }),
			}).pipe(Layer.provide(Authentication.layer(Authentication.test({ "token-ana": { subject: "ana" } }))))
		),
		Layer.provideMerge(syncBearerClient("token-ana")),
		Layer.provideMerge(version === undefined ? SyncProtocolClient : syncProtocolClient(version))
	)

/** A chain of a shift and 65 pings, each backlinking the one before: 65 deep, over the default 64. */
const deepChain = (courier: string, now: DateTime.Utc) =>
	chainOf("ana-phone", now, [
		shift(courier, "mon"),
		...Array.from({ length: 65 }, (_, i) => (ids: ReadonlyArray<string>): Draft => ({
			tag: "ShiftStarted",
			payload: { day: `d${i}` },
			backlinks: { courier: ids[i]! },
		})),
	])

describe("budget refusals and admission errors on the wire", () => {
	it.layer(rpcHub())("the current version", (it) => {
		it.effect("refuses a submission over a budget whole, with BatchTooLargeError naming it", () =>
			Effect.gen(function* () {
				const fleet = yield* seedFleet
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const error = yield* client
					.SubmitBatch({ chains: [deepChain(fleet.ana, yield* DateTime.now)], origin: "ana-phone" })
					.pipe(Effect.flip)
				expect(error).toMatchObject({ _tag: "BatchTooLargeError", budget: "chainDepth", limit: 64, count: 65, chains: 1 })
			}).pipe(Effect.scoped)
		)

		it.effect("answers a missing parent with ParentUnavailable", () =>
			Effect.gen(function* () {
				yield* seedFleet
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const now = yield* DateTime.now
				const orphan = chainOf("ana-phone", now, [() => ({ tag: "LocationPinged", payload: {}, backlinks: { shift: toWireEventId(hashEvent({ tag: "ShiftStarted", payload: { day: "x" }, occurredAt: now, backlinks: {} } as never)) } })])
				const { results } = yield* client.SubmitBatch({ chains: [orphan], origin: "ana-phone" })
				expect(results[0]?.error).toMatchObject({ _tag: "ParentUnavailable", backlinkKey: "shift" })
				expect(results[0]?.verdicts.map((v) => [v.verdict, v.reason])).toEqual([["refused", "ParentUnavailable"]])
			}).pipe(Effect.scoped)
		)
	})
})

// ============================================================================
// #494: admission's refusals are named by the rule (SY-2)
// ============================================================================

/** The fleet's hub, whose application check refuses every `CourierAdded` for `reason`. */
const refusingHub = (reason: string) =>
	Layer.fresh(
		hubServer({
			admit: Admission.make(registry, {
				relations: {
					self: () => Effect.succeed(true),
					assignedCourier: () => Effect.succeed(true),
					ownShift: () => Effect.succeed(true),
				},
				standing: () => Effect.succeed(Admission.everything),
				checks: [(event) => Effect.succeed(event.tag === "CourierAdded" ? Admission.refused(reason) : undefined)],
			}),
			receive: Receive.everything,
			backupSafe: BackupSafe.atHead,
		})
	).pipe(Layer.provideMerge(Memory.layer(registry)))

describe("#494: admission's refusals", () => {
	it.effect.fails("#494: a hub's check refuses a chain as ChainRefused, and a hub with no caller as Unauthenticated", () =>
		Effect.gen(function* () {
			const now = yield* DateTime.now
			const courier = (name: string) => (): Draft => ({ tag: "CourierAdded", payload: { name }, backlinks: {} })

			const alone = chainOf("ana-phone", now, [courier("cy")])
			const refused = yield* push(alone, "ana")
			expect(refused.error).toMatchObject({
				_tag: "ChainRefused",
				reason: "closed for stocktaking",
				eventId: alone.events[0]!.id,
			})
			expect(isRetryable(refused.error!)).toBe(false)

			// A CourierAdded and, in the same chain, an event that backlinks it.
			const withShift = chainOf("ana-phone", DateTime.add(now, { seconds: 5 }), [
				courier("dee"),
				(ids) => ({ tag: "ShiftStarted", payload: { day: "mon" }, backlinks: { courier: ids[0]! } }),
			])
			const followed = yield* push(withShift, "ana")
			const answered = chainResult({ chain: withShift, result: followed.result })
			expect(answered.verdicts.find((v) => v.eventId === withShift.events[1]!.id)?.verdict).toBe("refused")
			expect(answered.error).toMatchObject({ _tag: "ChainRefused", eventId: withShift.events[0]!.id })

			// No caller: every chain is refused as unauthenticated.
			const outcomes = yield* (yield* SyncServer).processBatch({
				chains: [chainOf("x", now, [courier("eve")]), chainOf("x", now, [courier("fay")])],
				origin: "x",
			})
			const failures = outcomes.map((o) => (Result.isFailure(o.result) ? o.result.failure : undefined))
			for (const failure of failures) {
				expect(failure).toBeInstanceOf(Unauthenticated)
				expect(failure?._tag).not.toBe("AuthorizationError")
			}
		}).pipe(Effect.provide(refusingHub("closed for stocktaking")))
	)

	it.effect.fails("#494: a broken path agreement is refused as PathAgreementViolated, on the wire as in the store", () => {
		const grants: Array<Grant> = []
		return Effect.gen(function* () {
			const fleet = yield* seedFleet
			grants.push({ assignment: fleet.boParcel.id, from: 0 })
			const now = yield* DateTime.now
			// ana's shift, bo's assignment.
			const crossedChain = chainOf("ana-phone", now, [shift(fleet.ana, "mon"), scan(fleet.boParcel.id, (ids) => ids[0]!)])
			const crossed = yield* push(crossedChain, "ana")
			expect(crossed.error).toMatchObject({
				_tag: "PathAgreementViolated",
				violations: [
					{
						eventTag: "ParcelScanned",
						pathA: "assignment.courier",
						pathB: "shift.courier",
						resolvedA: fleet.bo,
						resolvedB: fleet.ana,
					},
				],
			})
			expect((crossed.error as { readonly violations?: ReadonlyArray<unknown> } | undefined)?.violations).toHaveLength(1)
			expect(crossed.verdicts).toEqual(["admitted", "refused: PathAgreementViolated"])

			// The chain's result travels: encoded and decoded, the same error.
			const result = chainResult({ chain: crossedChain, result: crossed.result })
			const travelled = S.decodeSync(ChainResultSchema)(S.encodeSync(ChainResultSchema)(result))
			expect(travelled.error).toEqual(result.error)
			expect(travelled.error?._tag).toBe("PathAgreementViolated")
		}).pipe(Effect.provide(makeHub(grants, new Set(), [])))
	})
})
