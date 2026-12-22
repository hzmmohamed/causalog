/**
 * PushScheduler: which pending work goes next, and why.
 *
 * Push is intentional: the application declares, as data, which pending
 * events matter more than others, and the scheduler sends those first. The
 * declarations are **push selectors** (DR-25): a name, a filter (the store's
 * own `Filter` expressions, evaluated by each store as its reads evaluate
 * them), a priority and an optional time window. The ladder, top first:
 *
 * | | Rung | Kind |
 * |---|---|---|
 * | 1 | requests ({@link PushSchedulerService.requestSync}) | one-shot, preempts |
 * | 2 | selectors, by priority (highest first; ties in declaration order) | standing |
 * | 3 | the residual: everything still pending | standing |
 *
 * ## The residual is constructed, not configured
 *
 * {@link make} builds the bottom rung itself and there is no way to remove it.
 * Without it, any event outside every declared selector never uploads, the
 * single most data-loss-shaped thing in the push design. What `deadline`
 * moves is the residual's *window*, not its existence:
 *
 * - absent: `all`, the backlog drains whenever there is a connection;
 * - set: `olderThan(deadline)`, the floor: work older than the deadline
 *   uploads whenever there is a connection, the rest waits for a selector.
 *
 * ## Preemption is free
 *
 * Retry here is idempotent re-discovery: a chain not yet acknowledged is
 * still pending, so the next pass finds it again. There is no in-flight state
 * to cancel. The worker asks {@link PushSchedulerService.nextBatch} once per
 * iteration, so work a selector ranks first, produced mid-backlog-drain, waits
 * at most one submit. **Batch size is therefore a latency knob, not a
 * throughput one.**
 *
 * @module
 */
import { Context, DateTime, Duration, Effect, Layer, Match, Option, Ref, Stream } from "effect"

import { SyncQueue } from "causalog/sync-ports"

import { ADMISSION_BUDGETS } from "../protocol/SyncProtocol.js"

import type { ChainBudgets, EventChain } from "causalog/sync-ports"
import type { FilterExpr, SealedEventRegistry } from "causalog/store"
import type { ChainBounds, PendingChainsOptions } from "causalog/store/authoring"
import type { PersistedStorageError } from "causalog"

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
 */
export type PushWindow =
	| { readonly _tag: "all" }
	/** Recent work only — older events demote to the residual automatically. */
	| { readonly _tag: "since"; readonly age: Duration.Duration }
	/** Old work only — the deadline floor. */
	| { readonly _tag: "olderThan"; readonly age: Duration.Duration }
	/**
	 * A fixed span — the one window that is absolute rather than relative.
	 *
	 * `since`/`olderThan` are re-evaluated on every arbitration and mean
	 * something different each time; `between` is pinned at construction. They
	 * are different in kind, which is why this is a variant rather than a
	 * reinterpretation of the other two.
	 *
	 * Exists for a unit of work with a *span*: a survey's GPS trail cannot be
	 * reached by lineage (a fix backlinks the login, not the survey), so the
	 * only thing that identifies "this survey's trail" is when it happened.
	 */
	| {
			readonly _tag: "between"
			readonly from: DateTime.Utc
			readonly to: DateTime.Utc
	  }

export const allWindow: PushWindow = { _tag: "all" }
export const since = (age: Duration.Duration): PushWindow => ({
	_tag: "since",
	age,
})
export const olderThan = (age: Duration.Duration): PushWindow => ({
	_tag: "olderThan",
	age,
})
export const between = (from: DateTime.Utc, to: DateTime.Utc): PushWindow => ({
	_tag: "between",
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
 */
export interface PushSelector {
	/** Names the selector in logs, on the sync screen and in {@link PushBatch.source}. */
	readonly name: string
	readonly filter: FilterExpr<SealedEventRegistry, string>
	/** Higher first; selectors of equal priority in the order declared. */
	readonly priority: number
	/** Absent: `all`. */
	readonly window?: PushWindow
}

/** A one-shot request ({@link PushSchedulerService.requestSync}): a selector with no priority. */
export type PushRequest = Omit<PushSelector, "priority">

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

export const defaultPushSchedulerConfig: PushSchedulerConfig = { selectors: [] }

/** Which rung a batch came from: for logs and the sync screen. */
export type PushTier = "requested" | "selector" | "residual"

/** What the worker submits, plus where it came from. */
export interface PushBatch {
	readonly tier: PushTier
	/** The selector's or request's name; `residual` for the bottom rung. */
	readonly source: string
	readonly chains: ReadonlyArray<EventChain>
}

// ============================================================================
// Service
// ============================================================================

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
	) => Effect.Effect<Option.Option<PushBatch>, PersistedStorageError>

	/**
	 * The pending chains a filter selects (every pending chain without one):
	 * the input to `settled | syncing` on the sync screen. Closed over pending
	 * ancestors like any selection, so it counts what would actually be sent.
	 */
	readonly pendingChains: (
		filter?: FilterExpr<SealedEventRegistry, string>
	) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>
}

export class PushScheduler extends Context.Service<PushScheduler, PushSchedulerService>()(
	"@causalog/PushScheduler"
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
		Match.tag("all", () => true),
		Match.tag("since", (w) => bounds.last >= now - Duration.toMillis(w.age)),
		Match.tag("olderThan", (w) => bounds.first <= now - Duration.toMillis(w.age)),
		// Any event inside the span, for the same reason `since` uses `last`: a
		// chain that reaches back to an older ancestor is still this span's work.
		Match.tag("between", (w) => {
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
	readonly filter: FilterExpr<SealedEventRegistry, string> | undefined
	readonly window: PushWindow
}

/** Selectors by priority, highest first; a stable sort keeps declaration order on ties. */
const byPriority = (selectors: ReadonlyArray<PushSelector>): ReadonlyArray<PushSelector> =>
	[...selectors].sort((a, b) => b.priority - a.priority)

export const make = (
	origin: string,
	config: PushSchedulerConfig = defaultPushSchedulerConfig
): Effect.Effect<PushSchedulerService, never, SyncQueue> =>
	Effect.gen(function* () {
		const queue = yield* SyncQueue
		const selectorsRef = yield* Ref.make<ReadonlyArray<PushSelector>>(config.selectors)
		const deadlineRef = yield* Ref.make<Duration.Duration | undefined>(config.deadline)
		const requestedRef = yield* Ref.make<ReadonlyArray<PushRequest>>([])

		const select = (filter: FilterExpr<SealedEventRegistry, string> | undefined, options?: PendingChainsOptions) =>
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
					(r): Candidate => ({ tier: "requested", name: r.name, filter: r.filter, window: r.window ?? allWindow })
				),
				...byPriority(selectors).map(
					(s): Candidate => ({ tier: "selector", name: s.name, filter: s.filter, window: s.window ?? allWindow })
				),
				{
					tier: "residual" as const,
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
								candidate.tier === "requested" && chains.length === 0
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

export const PushSchedulerLive = (
	origin: string,
	config: PushSchedulerConfig = defaultPushSchedulerConfig
): Layer.Layer<PushScheduler, never, SyncQueue> => Layer.effect(PushScheduler, make(origin, config))
