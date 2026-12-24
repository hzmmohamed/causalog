/**
 * Registry skew between a device and its hub (EV02, second half;
 * `docs/architecture/evolution.md` §2 rules 1 and 4): the hub records the
 * registry a device presents in its handshake at the device's next
 * acknowledged sync, only ever forward, and judges deprecated tags by what it
 * recorded, never by what the device claims now.
 */
import { describe, expect, it } from "@effect/vitest"
import { Actor } from "causalog"
import { DateTime, Effect, Layer, Option, Result, Schema as S, Stream } from "effect"

import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { DeviceLedger, SyncInbox } from "../../../causalog/src/SyncPorts.js"
import { BOOK, libraryRegistry, MARY } from "../../../causalog/src/test/libraryFixture.js"
import { handshakeRequest, isRetryable } from "../protocol/SyncProtocol.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import { recentRegistries } from "../hub/Skew.js"
import { chainResult } from "../hub/SyncRpcServer.js"
import { SyncServer, SyncServerLive, layer as hubServer } from "../hub/SyncServer.js"

import type { SealedEventRegistry } from "../../../causalog/src/EventRegistry.js"

// ============================================================================
// Two builds: the device's (revision n) and the hub's (n + 1, MemberRegistered deprecated)
// ============================================================================

/** The device's build: the library as it was. */
const deviceRegistry = libraryRegistry
/** The next build: BookAdded gains `year` (revision 1). */
const revisedRegistry = libraryRegistry.revisePayload("BookAdded", {
	payload: S.Struct({ title: S.String, isbn: S.String, year: S.Number }),
	upcast: (old) => ({ ...old, year: 0 }),
})
/** The hub's build: the next one, with members now coming from elsewhere. */
const hubRegistry = revisedRegistry.deprecate("MemberRegistered", { reason: "members come from the directory" })

const presented = (registry: SealedEventRegistry) => handshakeRequest(registry, "phone-1").registry

// ============================================================================
// Chains as a device sends them
// ============================================================================

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const iso = DateTime.formatIso(at)

const event = (tag: string, payload: unknown, rev?: number) => ({
	id: toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks: {} })),
	tag,
	payload,
	backlinks: {},
	occurredAt: iso,
	...(rev === undefined ? {} : { rev }),
})

const chainOf = (...events: ReadonlyArray<ReturnType<typeof event>>) =>
	S.decodeSync(WireChainSchema)({ chainId: crypto.randomUUID(), origin: "phone-1", createdAt: iso, events })

const push = (...events: ReadonlyArray<ReturnType<typeof event>>) =>
	Effect.gen(function* () {
		const server = yield* SyncServer
		const outcomes = yield* server.processBatch({ chains: [chainOf(...events)], origin: "phone-1" }, caller)
		return outcomes[0]!
	})

const member = (name: string) => event("MemberRegistered", { name })

// ============================================================================
// Hubs
// ============================================================================

const caller = { actor: Actor.test(undefined, { principals: { account: "phone-owner" } }) as Actor.Value }

/** A hub on `hubRegistry` that knows the device's build as published. */
const hub = (published: ReadonlyArray<Registry.RegistryDescription> = [Registry.describe(deviceRegistry)]) =>
	Layer.fresh(
		hubServer({
			admit: Admission.make(hubRegistry, { standing: () => Effect.succeed(Admission.everything), published }),
			receive: Receive.everything,
			backupSafe: BackupSafe.atHead,
			// The test clock starts at 1970: every event here is claimed decades ahead (ClockAhead has its own tests).
			clockAhead: false,
		})
	).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(hubRegistry))))

const recorded = Effect.gen(function* () {
	const ledger = yield* DeviceLedger
	return Option.getOrThrow(yield* ledger.device("phone-1"))
})

describe("Registry skew at the hub (EV02)", () => {
	it.effect("records the presented registry at the next acknowledged sync, not at the handshake", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(deviceRegistry))
			const before = yield* recorded
			expect(before.fingerprint).toBeUndefined()
			expect(before.presented?.fingerprint).toBe(Registry.fingerprint(deviceRegistry))

			const outcome = yield* push(event("BookAdded", BOOK))
			expect(Result.isSuccess(outcome.result)).toBe(true)
			const after = yield* recorded
			expect(after.fingerprint).toBe(Registry.fingerprint(deviceRegistry))
			expect(after.revisions).toEqual(presented(deviceRegistry).revisions)
			expect(after.seenAt).toBeGreaterThan(0)
			expect((yield* recentRegistries()).map((r) => r.fingerprint)).toEqual([Registry.fingerprint(deviceRegistry)])
		}).pipe(Effect.provide(hub()))
	)

	it.effect("recentRegistries({ since }) lists a device seen at or after since, and leaves out one seen before", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(deviceRegistry))
			yield* push(event("BookAdded", BOOK))
			// When the hub last saw the device, as it recorded it.
			const seenAt = (yield* recorded).seenAt!

			const listed = yield* recentRegistries({ since: DateTime.makeUnsafe(seenAt - 60_000) })
			expect(listed.map((r) => [r.origin, r.fingerprint])).toEqual([["phone-1", Registry.fingerprint(deviceRegistry)]])
			expect(yield* recentRegistries({ since: DateTime.makeUnsafe(seenAt + 60_000) })).toEqual([])
			// `since` decides alone: a `days` window that would list the device does not.
			expect(yield* recentRegistries({ since: DateTime.makeUnsafe(seenAt + 60_000), days: 30, now: seenAt })).toEqual([])
		}).pipe(Effect.provide(hub()))
	)

	it.effect("accepts a deprecated tag from a device whose recorded registry predates the deprecation", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(deviceRegistry))
			yield* push(event("BookAdded", BOOK))
			const outcome = yield* push(member("Mary"))
			expect(Result.isSuccess(outcome.result)).toBe(true)
			const store = yield* EventStore
			expect((yield* store.getById(member("Mary").id)).tag).toBe("MemberRegistered")
		}).pipe(Effect.provide(hub()))
	)

	it.effect("refuses it from a device whose recorded registry knows the deprecation", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(hubRegistry))
			yield* push(event("BookAdded", BOOK))
			const outcome = yield* push(member("Mary"))
			expect(Result.isFailure(outcome.result)).toBe(true)
			const result = chainResult(outcome)
			expect(result.error).toMatchObject({
				_tag: "AuthorizationError",
				metadata: { refusal: "DeprecatedTagFromCurrentDevice", tag: "MemberRegistered" },
			})
			expect(result.verdicts).toEqual([
				{ eventId: member("Mary").id, verdict: "refused", reason: "DeprecatedTagFromCurrentDevice" },
			])
		}).pipe(Effect.provide(hub()))
	)

	it.effect("refuses it from a device recorded on a build the hub does not know", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(deviceRegistry))
			yield* push(event("BookAdded", BOOK))
			const outcome = yield* push(member("Mary"))
			expect(chainResult(outcome).verdicts[0]?.reason).toBe("DeprecatedTagFromCurrentDevice")
		}).pipe(Effect.provide(hub([])))
	)

	it.effect("a claimed older registry after a newer one was recorded changes nothing", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(hubRegistry))
			yield* push(event("BookAdded", BOOK))
			expect((yield* recorded).fingerprint).toBe(Registry.fingerprint(hubRegistry))

			// The device now claims the old build: kept as presented, never recorded.
			yield* server.present("phone-1", presented(deviceRegistry))
			yield* push(event("BookAdded", { title: "Another", isbn: "1" }))
			const record = yield* recorded
			expect(record.fingerprint).toBe(Registry.fingerprint(hubRegistry))
			expect(record.presented?.fingerprint).toBe(Registry.fingerprint(deviceRegistry))
			// So its deprecated tags are still judged by the newer registry.
			const outcome = yield* push(member("Mary"))
			expect(chainResult(outcome).verdicts[0]?.reason).toBe("DeprecatedTagFromCurrentDevice")

			// The same revisions without the deprecation (the device's build with
			// BookAdded revised) are not forward either.
			yield* server.present("phone-1", presented(revisedRegistry))
			yield* push(event("BookAdded", { title: "Third", isbn: "3" }))
			expect((yield* recorded).fingerprint).toBe(Registry.fingerprint(hubRegistry))
		}).pipe(Effect.provide(hub([Registry.describe(deviceRegistry), Registry.describe(revisedRegistry)])))
	)

	it.effect("moves forward from the device's build to the hub's", () =>
		Effect.gen(function* () {
			const server = yield* SyncServer
			yield* server.present("phone-1", presented(deviceRegistry))
			yield* push(event("BookAdded", BOOK))
			yield* server.present("phone-1", presented(hubRegistry))
			// Judged by the recorded (old) build while this sync is acknowledged.
			expect(Result.isSuccess((yield* push(member("Mary"))).result)).toBe(true)
			expect((yield* recorded).fingerprint).toBe(Registry.fingerprint(hubRegistry))
			expect(chainResult(yield* push(member("Bob"))).verdicts[0]?.reason).toBe("DeprecatedTagFromCurrentDevice")
		}).pipe(Effect.provide(hub()))
	)

	it.effect("accepts a deprecated tag from a device the hub recorded no registry for", () =>
		Effect.gen(function* () {
			expect(Result.isSuccess((yield* push(member("Mary"))).result)).toBe(true)
		}).pipe(Effect.provide(hub([])))
	)

	it.effect("a device on revision n and a hub on n + 1 sync both ways with every event kept", () =>
		Effect.gen(function* () {
			const device = yield* Layer.build(Layer.fresh(Memory.layer(deviceRegistry)))
			const server = yield* SyncServer
			const hubStore = yield* EventStore

			// Device → hub: a BookAdded at revision 0, read by the hub through its upcast.
			const old = event("BookAdded", BOOK)
			yield* server.present("phone-1", presented(deviceRegistry))
			expect(Result.isSuccess((yield* push(old)).result)).toBe(true)
			expect((yield* hubStore.getById(old.id as never)).payload).toEqual({ ...BOOK, year: 0 })

			// Hub → device: a BookAdded at revision 1, which the device keeps encoded.
			const newer = event("BookAdded", { title: "Weapons of Math Destruction", isbn: "978-0553418811", year: 2016 }, 1)
			const [stored] = yield* server.processBatch({ chains: [chainOf(newer)], origin: "phone-2" }, caller)
			expect(Result.isSuccess(stored!.result)).toBe(true)
			const page = yield* server.fetchByFilter(
				{ filters: [{ eventTag: "BookAdded", payloadPredicate: true, tracesTo: {} }], limit: 10 },
				caller
			)
			expect(page.events.map((e) => [e.id, e.rev ?? 0]).sort()).toEqual(
				[
					[old.id, 0],
					[newer.id, 1],
				].sort()
			)
			const kept = yield* Effect.gen(function* () {
				const inbox = yield* SyncInbox
				for (const served of page.events) yield* inbox.insertReplicatedEvent(served)
				const store = yield* EventStore
				return yield* store
					.query(makeLineageEventFilter(deviceRegistry, "BookAdded", { lineage: {} }), { decode: false })
					.pipe(Effect.flatMap(Stream.runCollect))
			}).pipe(Effect.provide(device))
			expect(kept.map((n) => n.id).sort()).toEqual([old.id, newer.id].sort())
			expect(MARY.name).toBe("Mary")
		}).pipe(Effect.scoped, Effect.provide(hub()))
	)
})

// ============================================================================
// #494: the refusal is named by the rule (SY-2)
// ============================================================================

describe("#494: a deprecated tag refused", () => {
	it.effect.fails("#494: a deprecated tag from a device that knows the deprecation is refused as DeprecatedEventSubmitted", () =>
		Effect.gen(function* () {
			const refusedBy = (published: ReadonlyArray<Registry.RegistryDescription> | undefined, presenting: SealedEventRegistry) =>
				Effect.gen(function* () {
					const server = yield* SyncServer
					yield* server.present("phone-1", presented(presenting))
					yield* push(event("BookAdded", BOOK))
					const outcome = yield* push(member("Mary"))
					expect(Result.isFailure(outcome.result)).toBe(true)
					return chainResult(outcome)
				}).pipe(Effect.provide(hub(published)))

			// The device's recorded registry knows the deprecation; then, one recorded on a build the hub does not know.
			for (const result of [yield* refusedBy(undefined, hubRegistry), yield* refusedBy([], deviceRegistry)]) {
				expect(result.error).toMatchObject({
					_tag: "DeprecatedEventSubmitted",
					tag: "MemberRegistered",
					eventId: member("Mary").id,
				})
				expect(isRetryable(result.error!)).toBe(false)
				expect(result.verdicts).toEqual([
					{ eventId: member("Mary").id, verdict: "refused", reason: "DeprecatedEventSubmitted" },
				])
			}
		})
	)
})
