/**
 * PushScheduler decides which pending events a device pushes next: the push
 * selectors (DR-25) an application declares, each a name, a kit filter, a
 * priority and an optional window, ranked above the residual, which takes
 * everything still pending and which {@link make} always builds.
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { Model, Registry } from "causalog"
 * import { PushScheduler } from "@causalog/sync/device"
 *
 * const registry = Registry.define({
 *   Shipping: {
 *     PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
 *   },
 * })
 * const { Filter } = Model.kit(registry)
 *
 * // Scans at Cairo go first; the rest of the backlog follows through the residual.
 * export const scheduler = PushScheduler.layer("courier-phone-17", {
 *   selectors: [{ name: "cairo", filter: Filter.tag("PackageScanned").where({ hub: "cairo" }), priority: 1 }],
 * })
 *
 * // "Sync this now": a request goes before every selector until it has nothing pending.
 * export const now = Effect.flatMap(PushScheduler.PushScheduler, (pushes) =>
 *   pushes.requestSync({ name: "giza", filter: Filter.tag("PackageScanned").where({ hub: "giza" }) })
 * )
 * ```
 *
 * The ladder, top first: the requests ({@link PushSchedulerService.requestSync},
 * one-shot), the selectors by priority (highest first, ties in the order
 * declared), then the residual. Each batch names its rung ({@link PushTier}:
 * `REQUESTED`, `SELECTOR` or `RESIDUAL`) and its source, the selector's or
 * request's name, or `residual`. `deadline` gives the residual a floor: work
 * older than it uploads whenever there is a connection, and the rest leaves
 * only through a selector or a request. The scheduler is asked once per
 * cycle, so new work a selector ranks first waits behind at most one submit.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Context, DateTime, Duration, Effect, Layer, Match, Option, Ref, Stream } from "effect"

import { SyncQueue } from "causalog/sync-ports"

import { ADMISSION_BUDGETS } from "../protocol/SyncProtocol.js"

import type { ChainBudgets, EventChain } from "causalog/sync-ports"
import type { FilterExpr } from "causalog/store"
import type { ChainBounds, PendingChainsOptions } from "causalog/store/authoring"
import type { Registry, StorageFailure } from "causalog"

// ============================================================================
// Windows
// ============================================================================

/**
 * The time window a tier applies on top of its lineage selector.
 *
 * Time is a push *selector*, never part of a selection: a selection must be closed
 * under ancestors, and `occurredAt > T` is not (an event at T+1 routinely
 * backlinks one at T−5h). It is safe here only because the unsynced-ancestor
 * closure in `getPendingChains` repairs whatever the selector cuts.
 *
 * @since 0.1.0
 * @experimental
 */
export type PushWindow =
	| { readonly _tag: "All" }
	/** Recent work only — older events demote to the residual automatically. */
	| { readonly _tag: "Since"; readonly age: Duration.Duration }
	/** Old work only — the deadline floor. */
	| { readonly _tag: "OlderThan"; readonly age: Duration.Duration }
	/**
	 * A fixed span — the one window that is absolute rather than relative.
	 *
	 * `since`/`olderThan` are re-evaluated on every arbitration and mean
	 * something different each time; `between` is pinned at construction. They
	 * are different in kind, which is why this is a variant rather than a
	 * reinterpretation of the other two.
	 *
	 * Exists for a unit of work with a *span*: a courier's location fixes
	 * during a delivery round cannot be reached by lineage (a fix backlinks
	 * the courier's shift, not the round), so the only thing that identifies
	 * "this round's fixes" is when they happened.
	 */
	| {
			readonly _tag: "Between"
			readonly from: DateTime.Utc
			readonly to: DateTime.Utc
	  }

/**
 * The window that takes every pending event, whatever its age.
 *
 * @since 0.1.0
 * @experimental
 */
export const allWindow: PushWindow = { _tag: "All" }

/**
 * The window of chains with an event that occurred within `age` of now.
 *
 * **Example** (Recent loans first)
 *
 * ```ts
 * import { Duration } from "effect"
 * import { PushScheduler } from "@causalog/sync/device"
 * import { Filter } from "./library.js"
 *
 * // Loans of the last day go first; older ones wait for the residual.
 * export const recentLoans: PushScheduler.PushSelector = {
 *   name: "recent-loans",
 *   filter: Filter.tag("BookLoaned"),
 *   priority: 1,
 *   window: PushScheduler.since(Duration.hours(24)),
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const since = (age: Duration.Duration): PushWindow => ({
	_tag: "Since",
	age,
})

/**
 * The window of chains whose earliest event occurred more than `age` ago.
 *
 * **Example** (Old returns before anything else)
 *
 * ```ts
 * import { Duration } from "effect"
 * import { PushScheduler } from "@causalog/sync/device"
 * import { Filter } from "./library.js"
 *
 * // Returns held back for two days outrank every other selector.
 * export const overdueReturns: PushScheduler.PushSelector = {
 *   name: "overdue-returns",
 *   filter: Filter.tag("BookReturned"),
 *   priority: 10,
 *   window: PushScheduler.olderThan(Duration.days(2)),
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const olderThan = (age: Duration.Duration): PushWindow => ({
	_tag: "OlderThan",
	age,
})

/**
 * The window of chains with an event that occurred from `from` to `to`.
 *
 * **Example** (The loans of one opening day)
 *
 * ```ts
 * import { DateTime } from "effect"
 * import { PushScheduler } from "@causalog/sync/device"
 * import { Filter } from "./library.js"
 *
 * // Pinned when it is made: the same span on every arbitration.
 * export const openingDay: PushScheduler.PushRequest = {
 *   name: "opening-day",
 *   filter: Filter.tag("BookLoaned"),
 *   window: PushScheduler.between(DateTime.makeUnsafe("2026-12-28T09:00:00Z"), DateTime.makeUnsafe("2026-12-28T17:00:00Z")),
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const between = (from: DateTime.Utc, to: DateTime.Utc): PushWindow => ({
	_tag: "Between",
	from,
	to,
})

// ============================================================================
// Selectors
// ============================================================================

/**
 * One push selector (DR-25): the pending events `filter` matches (with their
 * pending ancestors, without which the hub could store none of them), within
 * `window`, pushed before every selector of a lower `priority` and before the
 * residual.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PushSelector {
	/** Names the selector in logs, on the sync screen and in {@link PushBatch.source}. */
	readonly name: string
	readonly filter: FilterExpr<Registry.Any, string>
	/** Higher first; selectors of equal priority in the order declared. */
	readonly priority: number
	/** Absent: {@link allWindow}. */
	readonly window?: PushWindow
}

/**
 * A one-shot request ({@link PushSchedulerService.requestSync}): a selector with no priority.
 *
 * @since 0.1.0
 * @experimental
 */
export type PushRequest = Omit<PushSelector, "priority">

/**
 * What {@link make} starts with: the standing selectors and the residual's floor.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PushSchedulerConfig {
	/** The standing selectors; replaced by {@link PushSchedulerService.setSelectors}. */
	readonly selectors: ReadonlyArray<PushSelector>
	/**
	 * The residual's floor: when set, the residual takes only work older than
	 * this, and the rest leaves only through a selector or a request; absent,
	 * it takes everything.
	 *
	 * Measured on `occurredAt`, which is in the hash preimage and therefore a
	 * stable axis, unlike `persistedAt`.
	 */
	readonly deadline?: Duration.Duration | undefined
}

/**
 * No selectors and no floor: the residual pushes everything, oldest first.
 *
 * @since 0.1.0
 * @experimental
 */
export const defaultConfig: PushSchedulerConfig = { selectors: [] }

/**
 * Which rung a batch came from: for logs and the sync screen.
 *
 * @since 0.1.0
 * @experimental
 */
export type PushTier = "REQUESTED" | "SELECTOR" | "RESIDUAL"

/**
 * What the worker submits, plus where it came from.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PushBatch {
	readonly tier: PushTier
	/** The selector's or request's name; `residual` for the bottom rung. */
	readonly source: string
	readonly chains: ReadonlyArray<EventChain>
}

// ============================================================================
// Service
// ============================================================================

/**
 * The push scheduler: which pending chains go next, by request, selector and residual.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PushSchedulerService {
	/** Replace the standing selectors. The ladder is state: this is the normal path. */
	readonly setSelectors: (selectors: ReadonlyArray<PushSelector>) => Effect.Effect<void>

	readonly getSelectors: Effect.Effect<ReadonlyArray<PushSelector>>

	/** Set or clear the residual's floor ({@link PushSchedulerConfig.deadline}). */
	readonly setDeadline: (deadline: Duration.Duration | undefined) => Effect.Effect<void>

	/**
	 * "Sync this now." Preempts every selector until the request has nothing
	 * pending, then retires itself. A request of a name already requested
	 * replaces it.
	 */
	readonly requestSync: (request: PushRequest) => Effect.Effect<void>

	/** The outstanding one-shot requests, for the sync screen. */
	readonly getRequested: Effect.Effect<ReadonlyArray<PushRequest>>

	/**
	 * The next batch to submit, or `None` when nothing anywhere is eligible.
	 *
	 * Re-arbitrates from scratch every call: that is what makes preemption
	 * cost at most one submit.
	 */
	readonly nextBatch: (
		limit: number,
		/** Event budget, on top of the chain count: see {@link PendingChainsOptions}. */
		maxEvents?: number,
		/**
		 * The hub's chain budgets, as its handshake announced them (version 9,
		 * #350): a chain over them goes as consecutive chains within them.
		 * DR-22's defaults (`ADMISSION_BUDGETS`) when the device learned none.
		 */
		chainBudgets?: ChainBudgets
	) => Effect.Effect<Option.Option<PushBatch>, StorageFailure>

	/**
	 * The pending chains a filter selects (every pending chain without one):
	 * the input to `settled | syncing` on the sync screen. Closed over pending
	 * ancestors like any selection, so it counts what would actually be sent.
	 */
	readonly pendingChains: (
		filter?: FilterExpr<Registry.Any, string>
	) => Effect.Effect<ReadonlyArray<EventChain>, StorageFailure>
}

/**
 * The push scheduler, as {@link layer} provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class PushScheduler extends Context.Service<PushScheduler, PushSchedulerService>()(
	"causalog/PushScheduler"
) {}

// ============================================================================
// Implementation
// ============================================================================

/**
 * A chain is in a `since` window if **any** of its events is recent — a live
 * chain that reaches back to an old ancestor is still live work. It is past an
 * `olderThan` deadline if its **earliest** event is, which is what makes the
 * floor's promise about the age of the oldest thing you are still holding.
 */
const inWindow = (window: PushWindow, now: number, bounds: ChainBounds): boolean =>
	Match.value(window).pipe(
		Match.tag("All", () => true),
		Match.tag("Since", (w) => bounds.last >= now - Duration.toMillis(w.age)),
		Match.tag("OlderThan", (w) => bounds.first <= now - Duration.toMillis(w.age)),
		// Any event inside the span, for the same reason `since` uses `last`: a
		// chain that reaches back to an older ancestor is still this span's work.
		Match.tag("Between", (w) => {
			return (
				bounds.last >= DateTime.toEpochMillis(w.from) &&
				bounds.first <= DateTime.toEpochMillis(w.to)
			)
		}),
		Match.exhaustive
	)

/** One rung, flattened: what to select, through which window, at which tier. */
interface Candidate {
	readonly tier: PushTier
	readonly name: string
	readonly filter: FilterExpr<Registry.Any, string> | undefined
	readonly window: PushWindow
}

/** Selectors by priority, highest first; a stable sort keeps declaration order on ties. */
const byPriority = (selectors: ReadonlyArray<PushSelector>): ReadonlyArray<PushSelector> =>
	[...selectors].sort((a, b) => b.priority - a.priority)

/**
 * Builds the push scheduler for the device `origin`, over its store's sync queue.
 *
 * **Example** (Asking for the next batch)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { PushScheduler } from "@causalog/sync/device"
 * import { Filter } from "./library.js"
 *
 * export const next = Effect.gen(function* () {
 *   const scheduler = yield* PushScheduler.make("front-desk-tablet", {
 *     selectors: [{ name: "loans", filter: Filter.tag("BookLoaned"), priority: 1 }],
 *   })
 *   return yield* scheduler.nextBatch(50) // Option<PushBatch>: tier "SELECTOR", source "loans", while loans are pending
 * }) // Effect<Option<PushBatch>, StorageFailure, SyncQueue>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = (
	origin: string,
	config: PushSchedulerConfig = defaultConfig
): Effect.Effect<PushSchedulerService, never, SyncQueue> =>
	Effect.gen(function* () {
		const queue = yield* SyncQueue
		const selectorsRef = yield* Ref.make<ReadonlyArray<PushSelector>>(config.selectors)
		const deadlineRef = yield* Ref.make<Duration.Duration | undefined>(config.deadline)
		const requestedRef = yield* Ref.make<ReadonlyArray<PushRequest>>([])

		const select = (filter: FilterExpr<Registry.Any, string> | undefined, options?: PendingChainsOptions) =>
			queue.getPendingChains(origin, filter === undefined ? options : { ...options, filter })

		/**
		 * The ladder, top rung first. Built fresh per call: the selectors, the
		 * requests and the deadline all move underneath us, and re-reading is
		 * cheaper than invalidating.
		 */
		const ladder = Effect.gen(function* () {
			const selectors = yield* Ref.get(selectorsRef)
			const deadline = yield* Ref.get(deadlineRef)
			const requested = yield* Ref.get(requestedRef)
			return [
				...requested.map(
					(r): Candidate => ({ tier: "REQUESTED", name: r.name, filter: r.filter, window: r.window ?? allWindow })
				),
				...byPriority(selectors).map(
					(s): Candidate => ({ tier: "SELECTOR", name: s.name, filter: s.filter, window: s.window ?? allWindow })
				),
				{
					tier: "RESIDUAL" as const,
					name: "residual",
					filter: undefined,
					window: deadline === undefined ? allWindow : olderThan(deadline),
				},
			]
		})

		const nextBatch = (limit: number, maxEvents?: number, chainBudgets?: ChainBudgets) =>
			Effect.gen(function* () {
				const candidates = yield* ladder
				const now = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))

				/**
				 * `Stream.runHead` is pull-based, so rungs below the first
				 * productive one are never selected against: the arbitration
				 * costs one store query in the common case, not one per rung.
				 */
				return yield* Stream.fromIterable(candidates).pipe(
					Stream.mapEffect((candidate) =>
						// Window and budget go INTO the selection: the store stops once
						// the batch is full instead of materialising the whole backlog.
						select(candidate.filter, {
							admit: (bounds) => inWindow(candidate.window, now, bounds),
							maxChains: limit,
							maxEvents,
							// A chain over the hub's chain budgets (the ones it announced,
							// else DR-22's defaults) goes as consecutive chains within
							// them, never refused whole (#350).
							maxChainEvents: chainBudgets?.chainEvents ?? ADMISSION_BUDGETS.chainEvents,
							maxChainDepth: chainBudgets?.chainDepth ?? ADMISSION_BUDGETS.chainDepth,
						}).pipe(
							Effect.tap((chains) =>
								// A one-shot request with nothing left has done its job.
								// Retiring it here rather than on a timer is what keeps
								// "sync this now" a request and not a mode.
								candidate.tier === "REQUESTED" && chains.length === 0
									? Ref.update(requestedRef, (rs) => rs.filter((r) => r.name !== candidate.name))
									: Effect.void
							),
							Effect.map(
								(chains): PushBatch => ({ tier: candidate.tier, source: candidate.name, chains })
							)
						)
					),
					Stream.filter((batch) => batch.chains.length > 0),
					Stream.runHead
				)
			})

		return {
			setSelectors: (selectors) => Ref.set(selectorsRef, selectors),
			getSelectors: Ref.get(selectorsRef),
			setDeadline: (deadline) => Ref.set(deadlineRef, deadline),
			requestSync: (request) =>
				Ref.update(requestedRef, (rs) => [...rs.filter((r) => r.name !== request.name), request]),
			getRequested: Ref.get(requestedRef),
			nextBatch,
			pendingChains: (filter) => select(filter),
		}
	})

/**
 * {@link make} as a layer.
 *
 * **Example** (Loans first, and a floor for the rest)
 *
 * ```ts
 * import { Duration } from "effect"
 * import { PushScheduler } from "@causalog/sync/device"
 * import { Filter } from "./library.js"
 *
 * // The residual takes only what is older than an hour; newer work leaves through the selector.
 * export const scheduler = PushScheduler.layer("front-desk-tablet", {
 *   selectors: [{ name: "loans", filter: Filter.tag("BookLoaned"), priority: 1 }],
 *   deadline: Duration.hours(1),
 * }) // Layer<PushScheduler, never, SyncQueue>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = (
	origin: string,
	config: PushSchedulerConfig = defaultConfig
): Layer.Layer<PushScheduler, never, SyncQueue> => Layer.effect(PushScheduler, make(origin, config))
