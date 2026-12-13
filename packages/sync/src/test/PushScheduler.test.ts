/**
 * PushScheduler tests.
 *
 * Two properties carry most of the weight, because they are the ones a future
 * refactor is most likely to break quietly:
 *
 * - **the residual cannot be switched off**: with a deadline set and no
 *   selector, old work must still leave. Anything else is data loss with a
 *   preference attached.
 * - **a one-shot request retires itself**: "sync this now" is a request, not
 *   a mode, and a request that outlives its work would pin the top rung
 *   forever.
 *
 * The selectors are data (DR-25): a name, a filter, a priority and a window.
 * The scoped cases run on the memory store; every store's filter on
 * `getPendingChains` is the conformance suite's (`pendingChainsContract`).
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Layer, Option, Schema as S } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { tagsReaching } from "../../../causalog/src/EventRegistry.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { between, make as makeScheduler, olderThan, since } from "../device/PushScheduler.js"
import { SyncQueue } from "../../../causalog/src/SyncPorts.js"

import type { EventIdBrand } from "../../../causalog/src/GraphNode.js"

// ============================================================================
// Registry — a survey shaped like the real one
// ============================================================================

const registry = Registry.define({
	Identity: {
		PersonHired: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Surveys: {
		SurveyStarted: {
			payload: { label: S.String },
			backlinks: { startedBy: "PersonHired" },
			oneFactPer: ["label", "startedBy"],
		},
		ObservationRecorded: {
			payload: { note: S.String },
			backlinks: { survey: "SurveyStarted", recordedBy: "PersonHired" },
			oneFactPer: ["note", "survey", "recordedBy"],
		},
	},
})

/** The observations of one survey: a selector's filter. */
const surveyFilter = (survey: EventIdBrand<"SurveyStarted">) =>
	makeLineageEventFilter(registry, "ObservationRecorded", {
		lineage: { SurveyStarted: [survey] },
	})

/** Fresh store per test — the scheduler reads the store, so state must not leak. */
const makeLayer = () => Memory.layer(registry)

const schedulerTest = (name: string, self: Effect.Effect<void, unknown, EventStore | SyncQueue>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeLayer())))

// ============================================================================
// Seeding
// ============================================================================

/**
 * Two surveys, each with one observation, at a caller-chosen age.
 *
 * `occurredAt` is pinned rather than left to the clock because the windows are
 * the thing under test — a test that depended on wall time would be measuring
 * the runner, not the scheduler.
 */
const seed = (ageOfSecond: Duration.Duration) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const now = yield* DateTime.now
		const old = DateTime.subtractDuration(now, ageOfSecond)

		const first = yield* store.append(
			DraftEventChain.create(registry)
				.add("user", {
					tag: "PersonHired",
					payload: { name: "Alice" },
					backlinks: {},
					occurredAt: old,
				})
				.add("surveyA", (ctx) => ({
					tag: "SurveyStarted" as const,
					payload: { label: "A" },
					backlinks: { startedBy: ctx.refs.user },
					occurredAt: old,
				}))
				.add("obsA", (ctx) => ({
					tag: "ObservationRecorded" as const,
					payload: { note: "a1" },
					backlinks: { survey: ctx.refs.surveyA, recordedBy: ctx.refs.user },
					occurredAt: old,
				}))
		)

		const second = yield* store.append(
			DraftEventChain.create(registry)
				.add("surveyB", () => ({
					tag: "SurveyStarted" as const,
					payload: { label: "B" },
					backlinks: { startedBy: first.ids.user },
					occurredAt: now,
				}))
				.add("obsB", (ctx) => ({
					tag: "ObservationRecorded" as const,
					payload: { note: "b1" },
					backlinks: {
						survey: ctx.refs.surveyB,
						recordedBy: first.ids.user,
					},
					occurredAt: now,
				}))
		)

		return { ...first.ids, ...second.ids }
	})

const idsIn = (chains: ReadonlyArray<{ events: ReadonlyArray<{ id: string }> }>) =>
	new Set(chains.flatMap((c) => c.events.map((e) => String(e.id))))

// ============================================================================

describe("tagsReaching", () => {
	it.effect("finds direct and transitive descendants", () =>
		Effect.sync(() => {
			expect(tagsReaching(registry, "SurveyStarted")).toEqual(["ObservationRecorded"])
			// Transitive: an observation reaches the account through its survey as
			// well as directly. A scope built from this is what lets "everything in
			// this survey" stay correct as new event tags are added.
			expect(new Set(tagsReaching(registry, "PersonHired"))).toEqual(
				new Set(["SurveyStarted", "ObservationRecorded"])
			)
		})
	)

	it.effect("a leaf has no descendants, and nothing reaches itself", () =>
		Effect.sync(() => {
			expect(tagsReaching(registry, "ObservationRecorded")).toEqual([])
		})
	)
})

describe("PushScheduler", () => {
	schedulerTest(
		"falls through to the residual when nothing else is declared",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			const batch = yield* scheduler.nextBatch(10)
			expect(Option.isSome(batch)).toBe(true)
			if (Option.isNone(batch)) return

			expect(batch.value.tier).toBe("residual")
			// Everything pending, both surveys: the residual has no filter.
			expect(idsIn(batch.value.chains).has(String(ids.obsA))).toBe(true)
			expect(idsIn(batch.value.chains).has(String(ids.obsB))).toBe(true)
		})
	)

	schedulerTest(
		"a selector outranks the residual, with the pending ancestors of what it selects",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1", {
				selectors: [{ name: "survey B", filter: surveyFilter(ids.surveyB), priority: 1 }],
			})

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			expect(batch.value.tier).toBe("selector")
			expect(batch.value.source).toBe("survey B")
			const selected = idsIn(batch.value.chains)
			expect(selected.has(String(ids.obsB))).toBe(true)
			// Survey A is not selected and is not an ancestor of anything selected.
			expect(selected.has(String(ids.obsA))).toBe(false)
			// …but the pending ancestors of what IS selected come along, or the
			// hub answers MissingParentError forever.
			expect(selected.has(String(ids.surveyB))).toBe(true)
			expect(selected.has(String(ids.user))).toBe(true)
		})
	)

	schedulerTest(
		"a selector with a higher priority is pushed first, whatever the declaration order",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1", {
				selectors: [
					{ name: "survey A", filter: surveyFilter(ids.surveyA), priority: 1 },
					{ name: "survey B", filter: surveyFilter(ids.surveyB), priority: 5 },
				],
			})

			const first = yield* scheduler.nextBatch(10)
			if (Option.isNone(first)) throw new Error("expected a batch")
			expect(first.value.source).toBe("survey B")
			expect(idsIn(first.value.chains).has(String(ids.obsA))).toBe(false)

			// Survey B acknowledged: the next selector down has its turn.
			const queue = yield* SyncQueue
			yield* queue.recordSyncOutcome([...idsIn(first.value.chains)], { _tag: "Synced" })
			const second = yield* scheduler.nextBatch(10)
			if (Option.isNone(second)) throw new Error("expected a batch")
			expect(second.value.source).toBe("survey A")
			expect(idsIn(second.value.chains).has(String(ids.obsA))).toBe(true)
		})
	)

	schedulerTest(
		"equal priorities keep the declaration order",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1", {
				selectors: [
					{ name: "survey A", filter: surveyFilter(ids.surveyA), priority: 2 },
					{ name: "survey B", filter: surveyFilter(ids.surveyB), priority: 2 },
				],
			})
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.source)).toEqual(Option.some("survey A"))
		})
	)

	schedulerTest(
		"a `since` window keeps a selector to recent work",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			// Survey A is ten hours old; a fifteen-minute window must not claim
			// it, so the selector finds nothing and the residual takes over.
			const scheduler = yield* makeScheduler("device-1", {
				selectors: [
					{ name: "live", filter: surveyFilter(ids.surveyA), priority: 1, window: since(Duration.minutes(15)) },
				],
			})

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")
			expect(batch.value.tier).toBe("residual")
		})
	)

	schedulerTest(
		"a user request preempts every selector",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1", {
				selectors: [{ name: "survey B", filter: surveyFilter(ids.surveyB), priority: 100 }],
			})
			yield* scheduler.requestSync({ name: "sync survey A", filter: surveyFilter(ids.surveyA) })

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			expect(batch.value.tier).toBe("requested")
			expect(batch.value.source).toBe("sync survey A")
			expect(idsIn(batch.value.chains).has(String(ids.obsA))).toBe(true)
		})
	)

	schedulerTest(
		"a request retires itself once it has nothing pending",
		Effect.gen(function* () {
			const queue = yield* SyncQueue
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			const filter = surveyFilter(ids.surveyA)
			yield* scheduler.requestSync({ name: "sync survey A", filter })
			expect((yield* scheduler.getRequested).length).toBe(1)

			// Acknowledge everything the request would have sent.
			const selected = yield* scheduler.pendingChains(filter)
			yield* queue.recordSyncOutcome([...idsIn(selected)], { _tag: "Synced" })

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			// It stepped aside rather than pinning the top rung on an empty request.
			expect(batch.value.tier).not.toBe("requested")
			expect((yield* scheduler.getRequested).length).toBe(0)
		})
	)

	schedulerTest(
		"a `between` window selects a fixed span",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")
			const now = yield* DateTime.now

			// Survey A sits ten hours back. A span covering only the last hour
			// must not claim it, and the residual takes over.
			yield* scheduler.setSelectors([
				{
					name: "span",
					filter: surveyFilter(ids.surveyA),
					priority: 1,
					window: between(DateTime.subtractDuration(now, Duration.hours(1)), now),
				},
			])
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.tier)).toEqual(Option.some("residual"))

			// Widen the span to cover it and the selector claims it back.
			yield* scheduler.setSelectors([
				{
					name: "span",
					filter: surveyFilter(ids.surveyA),
					priority: 1,
					window: between(DateTime.subtractDuration(now, Duration.hours(12)), now),
				},
			])
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.tier)).toEqual(Option.some("selector"))
		})
	)

	schedulerTest(
		"olderThan measures the oldest event in a chain",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			// Survey B's own events are minutes old, but its closure reaches the
			// ten-hour-old user account. The floor is a statement about the oldest
			// thing still in hand, so the chain qualifies.
			const scheduler = yield* makeScheduler("device-1", {
				selectors: [
					{ name: "old B", filter: surveyFilter(ids.surveyB), priority: 1, window: olderThan(Duration.hours(4)) },
				],
			})

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")
			expect(batch.value.tier).toBe("selector")
		})
	)

	schedulerTest(
		"the deadline floor survives having no selector",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1", { selectors: [], deadline: Duration.hours(4) })

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			// Ten hours old, past a four-hour floor: it leaves regardless. This
			// is the promise the floor exists to make.
			expect(batch.value.tier).toBe("residual")
			expect(idsIn(batch.value.chains).has(String(ids.obsA))).toBe(true)
		})
	)

	schedulerTest(
		"with a deadline, work inside it waits unless a selector takes it",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.minutes(5))
			const scheduler = yield* makeScheduler("device-1", { selectors: [], deadline: Duration.hours(4) })

			// Nothing eligible is not the same as nothing pending: the device
			// idles holding work until the window opens.
			expect(Option.isNone(yield* scheduler.nextBatch(10))).toBe(true)

			yield* scheduler.setSelectors([{ name: "survey B", filter: surveyFilter(ids.surveyB), priority: 1 }])
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.source)).toEqual(Option.some("survey B"))

			// Clearing the deadline lets the residual take the rest.
			yield* scheduler.setSelectors([])
			yield* scheduler.setDeadline(undefined)
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.tier)).toEqual(Option.some("residual"))
		})
	)

	schedulerTest(
		"the batch limit is respected",
		Effect.gen(function* () {
			yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			const batch = yield* scheduler.nextBatch(1)
			if (Option.isNone(batch)) throw new Error("expected a batch")
			expect(batch.value.chains.length).toBe(1)
		})
	)

	schedulerTest(
		"nothing pending yields None",
		Effect.gen(function* () {
			const scheduler = yield* makeScheduler("device-1")
			expect(Option.isNone(yield* scheduler.nextBatch(10))).toBe(true)
		})
	)
})
