/**
 * Pending chains: `getPendingChains` groups the outbound queue the same
 * way on every store, through `buildPendingChains` (`src/PendingChains.ts`).
 * A chain starts at a pending event none of whose parents is pending, holds
 * what is reachable from it through pending children, parents first; chains
 * come in queue order; replicated, synced and local-only events are never in
 * one; the window and the budget apply to whole chains. Where the store also
 * reports `syncProgress`, its pending counts are the chains' events, and each
 * tag's `oldestPendingAt` is its oldest pending `occurredAt`.
 *
 * A filter (`PendingChainsOptions.filter`, a push selector's) selects
 * the pending events it matches, evaluated as the store's reads evaluate it,
 * with their pending ancestors. A refused or quarantined event (`SyncOutcome`)
 * leaves the queue for good and is counted, with its reason; `Synced` outranks
 * both, and the last `Synced` token is the store's hub token.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Schema as S } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain, makeLineageEventFilter, Position } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox, SyncQueue, SyncStatus, toWireEventId } from "../internal/coreSource.js"
import type { EventId, EventIdBrand } from "causalog"
import type { EventChain } from "causalog/sync-ports"
import type { FetchEventResponse } from "../internal/coreSource.js"

import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"

const Named = S.Struct({ name: S.String })

const registry = Registry.define({
	Test: {
		Root: { payload: Named.fields, oneFactPer: [] },
		Child: { payload: Named.fields, backlinks: { root: "Root" }, oneFactPer: ["root"] },
		Grand: { payload: Named.fields, backlinks: { child: "Child" }, oneFactPer: ["child"] },
	},
})

const at = (iso: string) => DateTime.makeUnsafe(iso)
const T0 = at("2026-01-01T00:00:00Z")

const appendRoot = (name: string, occurredAt = T0) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry).add("root", {
				tag: "Root",
				payload: { name },
				backlinks: {},
				occurredAt,
			})
		)
	).pipe(Effect.map((r) => String(r.ids.root)))

const appendChild = (root: string, name: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry)
				.add("child", (ctx) => ({
					tag: "Child",
					payload: { name },
					backlinks: { root: ctx.input("root", "Root") },
					occurredAt: T0,
				}))
				.provide({ root: root as EventIdBrand<"Root"> })
		)
	).pipe(Effect.map((r) => String(r.ids.child)))

const appendGrand = (child: string, name: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry)
				.add("grand", (ctx) => ({
					tag: "Grand",
					payload: { name },
					backlinks: { child: ctx.input("child", "Child") },
					occurredAt: T0,
				}))
				.provide({ child: child as EventIdBrand<"Child"> })
		)
	).pipe(Effect.map((r) => String(r.ids.grand)))

const chains = (options?: Parameters<SyncQueue["Service"]["getPendingChains"]>[1]) =>
	Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("device-1", options))

const idsOf = (found: ReadonlyArray<EventChain>) =>
	found.map((chain) => chain.events.map((e) => String(e.id)))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const describePendingChainsContract = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncQueue)(`${subject.name}: pending chains`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | Capability>) =>
			self.pipe(Effect.provide(subject.layer(registry)))

		it.effect("an empty queue has no chains", () =>
			run(Effect.gen(function* () {
				expect(yield* chains()).toEqual([])
			}))
		)

		it.effect("each chain carries its events as stored, a fresh id and the device", () =>
			run(
				Effect.gen(function* () {
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					const child = yield* appendChild(root, "c")
					const found = yield* chains()
					expect(found).toHaveLength(1)
					const [chain] = found
					expect(chain.origin).toBe("device-1")
					expect(chain.chainId).toMatch(UUID)
					expect(chain.events).toEqual([
						{
							id: root,
							tag: "Root",
							payload: { name: "r" },
							backlinks: {},
							occurredAt: T0,
							rev: 0,
						},
						{
							id: child,
							tag: "Child",
							payload: { name: "c" },
							backlinks: { root },
							occurredAt: T0,
							rev: 0,
						},
					])
					const again = yield* chains()
					expect(again[0].chainId).not.toBe(chain.chainId)
					// Still pending until marked: the same events chain again.
					expect(idsOf(again)).toEqual(idsOf(found))
					yield* queue.recordSyncOutcome([root, child], { _tag: "Synced" })
					expect(yield* chains()).toEqual([])
				})
			)
		)

		it.effect("independent events are separate chains, in queue order", () =>
			run(
				Effect.gen(function* () {
					const a = yield* appendRoot("a")
					const b = yield* appendRoot("b")
					const c = yield* appendRoot("c")
					expect(idsOf(yield* chains())).toEqual([[a], [b], [c]])
				})
			)
		)

		it.effect("a chain holds what descends from its root, parents first, breadth first", () =>
			run(
				Effect.gen(function* () {
					const root = yield* appendRoot("r")
					const other = yield* appendRoot("o")
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					const g = yield* appendGrand(c1, "g")
					const c3 = yield* appendChild(other, "c3")
					expect(idsOf(yield* chains())).toEqual([
						[root, c1, c2, g],
						[other, c3],
					])
				})
			)
		)

		it.effect("a pending event under a synced parent roots its own chain", () =>
			run(
				Effect.gen(function* () {
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					yield* queue.recordSyncOutcome([root], { _tag: "Synced" })
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					const g = yield* appendGrand(c2, "g")
					expect(idsOf(yield* chains())).toEqual([[c1], [c2, g]])
				})
			)
		)

		it.effect.skipIf(!subject.capabilities.syncInbox)(
			"a replicated event is never in a chain; its local child is",
			() =>
				run(
					Effect.gen(function* () {
						const inbox = yield* SyncInbox
						const content = { tag: "Root", payload: { name: "remote" }, occurredAt: T0, backlinks: {} }
						const id = toWireEventId(hashEvent(content))
						const remote: FetchEventResponse = {
							...content,
							id: id as EventId,
							persistedAt: T0,
						}
						yield* inbox.insertReplicatedEvent(remote)
						const child = yield* appendChild(id, "local")
						expect(idsOf(yield* chains())).toEqual([[child]])
					})
				)
		)

		it.effect("the budget takes whole chains in order; the first is always taken", () =>
			run(
				Effect.gen(function* () {
					const a = yield* appendRoot("a")
					const a1 = yield* appendChild(a, "a1")
					const a2 = yield* appendChild(a, "a2")
					const b = yield* appendRoot("b")
					const c = yield* appendRoot("c")
					expect(idsOf(yield* chains({ maxChains: 2 }))).toEqual([[a, a1, a2], [b]])
					expect(idsOf(yield* chains({ maxEvents: 4 }))).toEqual([[a, a1, a2], [b]])
					expect(idsOf(yield* chains({ maxEvents: 1 }))).toEqual([[a, a1, a2]])
					expect(idsOf(yield* chains({ maxEvents: 5 }))).toEqual([[a, a1, a2], [b], [c]])
				})
			)
		)

		it.effect.skipIf(!subject.capabilities.syncStatus)(
			"sync progress counts the chains' events as pending, with each tag's oldest pending time",
			() =>
				run(
					Effect.gen(function* () {
						const queue = yield* SyncQueue
						const status = yield* SyncStatus
						const progress = Effect.map(status.syncProgress(), (stats) =>
							Object.fromEntries(
								stats.map((s) => [s.tag, { pending: s.pending, blocked: s.blocked, oldestPendingAt: s.oldestPendingAt }])
							)
						)
						const pendingInChains = Effect.map(chains(), (found) =>
							found.reduce((n, chain) => n + chain.events.length, 0)
						)
						const ms = (iso: string) => DateTime.toEpochMillis(at(iso))

						const mid = yield* appendRoot("mid", at("2026-01-02T00:00:00Z"))
						const early = yield* appendRoot("early", at("2025-12-31T00:00:00Z"))
						yield* appendRoot("late", at("2026-01-03T00:00:00Z"))
						yield* appendChild(early, "child")
						expect(yield* progress).toEqual({
							Root: { pending: 3, blocked: 0, oldestPendingAt: ms("2025-12-31T00:00:00Z") },
							Child: { pending: 1, blocked: 0, oldestPendingAt: ms("2026-01-01T00:00:00Z") },
						})
						expect(yield* pendingInChains).toBe(4)

						// The oldest leaves: the next oldest is the tag's floor.
						yield* queue.recordSyncOutcome([early], { _tag: "Synced" })
						expect((yield* progress).Root).toEqual({ pending: 2, blocked: 0, oldestPendingAt: ms("2026-01-02T00:00:00Z") })
						expect(yield* pendingInChains).toBe(3)

						// Nothing pends: no floor.
						const rest = (yield* chains()).flatMap((chain) => chain.events.map((e) => String(e.id)))
						yield* queue.recordSyncOutcome([...rest, mid], { _tag: "Synced" })
						expect(yield* progress).toEqual({
							Root: { pending: 0, blocked: 0, oldestPendingAt: null },
							Child: { pending: 0, blocked: 0, oldestPendingAt: null },
						})
						expect(yield* pendingInChains).toBe(0)
					})
				)
		)

		it.effect("the window admits chains by event time before the budget", () =>
			run(
				Effect.gen(function* () {
					yield* appendRoot("early", at("2026-01-01T00:00:00Z"))
					const mid = yield* appendRoot("mid", at("2026-01-02T00:00:00Z"))
					const late = yield* appendRoot("late", at("2026-01-03T00:00:00Z"))
					const from = DateTime.toEpochMillis(at("2026-01-02T00:00:00Z"))
					const admit = ({ first }: { readonly first: number }) => first >= from
					expect(idsOf(yield* chains({ admit }))).toEqual([[mid], [late]])
					expect(idsOf(yield* chains({ admit, maxChains: 1 }))).toEqual([[mid]])
				})
			)
		)
		// ----------------------------------------------------------------
		// Push selectors: a filter on the queue (PR133)
		// ----------------------------------------------------------------

		/** Grand events under root `root`. */
		const grandsUnder = (root: string) =>
			makeLineageEventFilter(registry, "Grand", { lineage: { Root: [root as EventIdBrand<"Root">] } })
		/** Child events under root `root`. */
		const childrenOf = (root: string) =>
			makeLineageEventFilter(registry, "Child", { lineage: { Root: [root as EventIdBrand<"Root">] } })

		it.effect("a filter selects the pending events it matches, with their pending ancestors", () =>
			run(
				Effect.gen(function* () {
					const root = yield* appendRoot("r")
					yield* appendRoot("o")
					const c1 = yield* appendChild(root, "c1")
					yield* appendChild(root, "c2")
					const g = yield* appendGrand(c1, "g")
					expect(idsOf(yield* chains({ filter: grandsUnder(root) }))).toEqual([[root, c1, g]])
				})
			)
		)

		it.effect("a filter's ancestors already synced are not sent again", () =>
			run(
				Effect.gen(function* () {
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					yield* queue.recordSyncOutcome([root], { _tag: "Synced" })
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					yield* appendGrand(c2, "g")
					expect(idsOf(yield* chains({ filter: childrenOf(root) }))).toEqual([[c1], [c2]])
				})
			)
		)

		it.effect("a filter reads payloads and combines with Filter.or, as a read does", () =>
			run(
				Effect.gen(function* () {
					const a = yield* appendRoot("a")
					yield* appendRoot("b")
					const c = yield* appendRoot("c")
					const named = (name: string) =>
						makeLineageEventFilter(registry, "Root", { payload: { "==": [{ var: "name" }, name] } })
					expect(idsOf(yield* chains({ filter: named("c") }))).toEqual([[c]])
					expect(idsOf(yield* chains({ filter: Model.kit(registry).Filter.or(named("a"), named("c")) }))).toEqual([[a], [c]])
				})
			)
		)

		it.effect("a filter matching nothing pending selects nothing", () =>
			run(
				Effect.gen(function* () {
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					const c1 = yield* appendChild(root, "c1")
					expect(yield* chains({ filter: grandsUnder(root) })).toEqual([])
					yield* queue.recordSyncOutcome([root, c1], { _tag: "Synced" })
					expect(yield* chains({ filter: childrenOf(root) })).toEqual([])
				})
			)
		)

		it.effect("the window and the budget apply after the filter", () =>
			run(
				Effect.gen(function* () {
					const root = yield* appendRoot("r")
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					const other = yield* appendRoot("o")
					yield* appendChild(other, "c3")
					// One chain under `root`; the budget cannot reach `other`'s.
					expect(idsOf(yield* chains({ filter: childrenOf(root), maxChains: 5 }))).toEqual([[root, c1, c2]])
					expect(yield* chains({ filter: childrenOf(root), admit: () => false })).toEqual([])
				})
			)
		)

		it.effect("a filter never selects a refused event", () =>
			run(
				Effect.gen(function* () {
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					yield* queue.recordSyncOutcome([c1], { _tag: "Refused", reason: "no" })
					expect(idsOf(yield* chains({ filter: childrenOf(root) }))).toEqual([[root, c2]])
				})
			)
		)

		// ----------------------------------------------------------------
		// Refused and quarantined events (SyncOutcome, PR133)
		// ----------------------------------------------------------------

		const verdictCounts = Effect.flatMap(SyncStatus, (status) => status.syncProgress()).pipe(
			Effect.map((stats) =>
				Object.fromEntries(
					stats.map((s) => [
						s.tag,
						{ pending: s.pending, refused: s.refused, quarantined: s.quarantined, reasons: s.reasons },
					])
				)
			)
		)

		it.effect("refused and quarantined events leave the queue for good", () =>
			run(
				Effect.gen(function* () {
					const queue = yield* SyncQueue
					const a = yield* appendRoot("a")
					const b = yield* appendRoot("b")
					const c = yield* appendRoot("c")
					yield* queue.recordSyncOutcome([a], { _tag: "Refused", reason: "not allowed" })
					yield* queue.recordSyncOutcome([b], { _tag: "Quarantined", reason: "standing lapsed" })
					expect(idsOf(yield* chains())).toEqual([[c]])
					// Not offered again however often the queue is read.
					expect(idsOf(yield* chains())).toEqual([[c]])
				})
			)
		)

		it.effect.skipIf(!subject.capabilities.syncStatus)(
			"sync progress counts refused and quarantined events with their reasons",
			() =>
				run(
					Effect.gen(function* () {
						const queue = yield* SyncQueue
						const ids = [
							yield* appendRoot("a"),
							yield* appendRoot("b"),
							yield* appendRoot("c"),
							yield* appendRoot("d"),
						]
						const root = yield* appendRoot("e")
						yield* appendChild(root, "child")
						yield* queue.recordSyncOutcome([ids[0], ids[1]], { _tag: "Refused", reason: "not allowed" })
						yield* queue.recordSyncOutcome([ids[2]], { _tag: "Refused", reason: "malformed" })
						yield* queue.recordSyncOutcome([ids[3]], { _tag: "Quarantined", reason: "standing lapsed" })
						expect(yield* verdictCounts).toEqual({
							Root: {
								pending: 1,
								refused: 3,
								quarantined: 1,
								reasons: [
									{ outcome: "Quarantined", reason: "standing lapsed", count: 1 },
									{ outcome: "Refused", reason: "malformed", count: 1 },
									{ outcome: "Refused", reason: "not allowed", count: 2 },
								],
							},
							Child: { pending: 1, refused: 0, quarantined: 0, reasons: [] },
						})
					})
				)
		)

		it.effect.skipIf(!subject.capabilities.syncStatus)(
			"sync progress counts the hub's flags on uploaded events (TM02); a flag is no verdict",
			() =>
				run(
					Effect.gen(function* () {
						const queue = yield* SyncQueue
						const a = yield* appendRoot("a")
						const b = yield* appendRoot("b")
						const c = yield* appendRoot("c")
						const d = yield* appendRoot("d")
						yield* queue.recordSyncOutcome([d], { _tag: "Refused", reason: "no" })
						// Synced with the hub's flag: uploaded all the same, and the flag outranks the refusal too.
						yield* queue.recordSyncOutcome([a, b, d], { _tag: "Synced", flag: "older than last sync" })
						yield* queue.recordSyncOutcome([c], { _tag: "Synced" })
						// A later verdict leaves a flagged event as it is.
						yield* queue.recordSyncOutcome([a], { _tag: "Quarantined", reason: "late" })
						expect(yield* verdictCounts).toEqual({
							Root: {
								pending: 0,
								refused: 0,
								quarantined: 0,
								reasons: [{ outcome: "Flagged", reason: "older than last sync", count: 3 }],
							},
						})
						expect(yield* chains()).toEqual([])
					})
				)
		)

		it.effect.skipIf(!subject.capabilities.syncStatus)(
			"Synced outranks a verdict; a verdict never undoes Synced",
			() =>
				run(
					Effect.gen(function* () {
						const queue = yield* SyncQueue
						const a = yield* appendRoot("a")
						const b = yield* appendRoot("b")
						yield* queue.recordSyncOutcome([a], { _tag: "Refused", reason: "no" })
						yield* queue.recordSyncOutcome([a], { _tag: "Synced" })
						yield* queue.recordSyncOutcome([b], { _tag: "Synced" })
						yield* queue.recordSyncOutcome([b], { _tag: "Quarantined", reason: "late" })
						expect(yield* verdictCounts).toEqual({
							Root: { pending: 0, refused: 0, quarantined: 0, reasons: [] },
						})
						expect(yield* chains()).toEqual([])
					})
				)
		)

		it.effect.skipIf(!subject.capabilities.syncStatus)(
			"the last Synced token is the store's hub token",
			() =>
				run(
					Effect.gen(function* () {
						const queue = yield* SyncQueue
						const status = yield* SyncStatus
						const token = (n: number) => ({ position: Position.make(`hub-position-${n}`) })
						expect(Option.isNone(yield* status.hubToken())).toBe(true)
						const a = yield* appendRoot("a")
						yield* queue.recordSyncOutcome([a], { _tag: "Synced", token: token(1) })
						expect(yield* status.hubToken()).toEqual(Option.some(token(1)))
						// A verdict or a token-less Synced leaves it; a later token replaces it.
						const b = yield* appendRoot("b")
						yield* queue.recordSyncOutcome([b], { _tag: "Refused", reason: "no" })
						yield* queue.recordSyncOutcome([], { _tag: "Synced" })
						expect(yield* status.hubToken()).toEqual(Option.some(token(1)))
						yield* queue.recordSyncOutcome([], { _tag: "Synced", token: token(2) })
						expect(yield* status.hubToken()).toEqual(Option.some(token(2)))
					})
				)
		)
	})
