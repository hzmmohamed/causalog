/**
 * Bounding a `getPendingChains` selection.
 *
 * The push worker ships one batch per cycle, and a backlog on a working device
 * is thousands of events — mostly GPS fixes, each its own chain. A store that
 * materialised every pending chain to hand back the first ten did work
 * proportional to the backlog on every cycle, on the JS thread, and the app
 * stuttered for as long as the drain lasted. These options let a store stop
 * once the batch is full, before reading anything it would throw away.
 */
import { DateTime, Effect } from "effect"

import { makeUuid7s } from "./Uuid7.js"

import type { EventChain, PersistedEvent } from "./EventChain.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { AnyRegistry } from "./EventRegistry.js"

/**
 * A chain's event-time span, epoch ms.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ChainBounds {
	readonly first: number
	readonly last: number
}

/**
 * Which pending chains `selectPendingChains` selects, and how many.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PendingChainsOptions {
	/**
	 * Select only the pending events this filter matches, and their pending
	 * ancestors (without which the hub could store none of them): a push
	 * selector's filter. Each store evaluates it as its reads do. Applied
	 * before the window and the budget; absent, every pending event.
	 */
	readonly filter?: FilterExpr<AnyRegistry, string>
	/**
	 * Admit a chain by its event-time span. Applied BEFORE the budget, so a
	 * window never comes back empty just because out-of-window chains filled
	 * the batch first.
	 */
	readonly admit?: (bounds: ChainBounds) => boolean
	/** Stop after this many chains. */
	readonly maxChains?: number
	/**
	 * Stop before a chain that would take the batch past this many events.
	 * The first chain is always taken whatever its size — a chain is the
	 * unit of submission and cannot be split, so refusing it would stall
	 * the queue behind it forever.
	 */
	readonly maxEvents?: number
	/**
	 * Cut a chain longer than this many events into consecutive chains of at
	 * most this many, each sent after the one it continues (its parents are
	 * held by then, or earlier in the same batch): the hub's admission budget
	 * of events a chain (DR-22). Applied before the budget, so a day of
	 * readings hung off one episode recorded offline still goes. Absent, no cut.
	 */
	readonly maxChainEvents?: number
	/**
	 * Likewise, cut a chain so that no event has more than this many
	 * ancestors on a path inside its chain: the hub's admission budget of
	 * depth inside a chain (DR-22). Absent, no cut.
	 */
	readonly maxChainDepth?: number
}

/**
 * Cut a chain (parents first) into consecutive chains within `maxEvents` events
 * and `maxDepth` in-chain depth each: every event goes to the current slice
 * unless that would break a limit, when a new slice starts. A slice's events'
 * parents are in it or in an earlier slice, so the slices, in order, are
 * chains a hub admits one after another.
 */
export const sliceChain = <E extends { readonly id: string; readonly backlinks: unknown }>(
	events: ReadonlyArray<E>,
	maxEvents = Number.POSITIVE_INFINITY,
	maxDepth = Number.POSITIVE_INFINITY
): ReadonlyArray<ReadonlyArray<E>> => {
	const limit = Math.max(1, maxEvents)
	const slices: Array<Array<E>> = []
	let current: Array<E> = []
	let depth = new Map<string, number>()
	for (const event of events) {
		const own = (parents: ReadonlyMap<string, number>) =>
			Object.values(event.backlinks as Record<string, string>).reduce(
				(deepest, parent) => Math.max(deepest, (parents.get(parent) ?? -1) + 1),
				0
			)
		if (current.length > 0 && (current.length >= limit || own(depth) > maxDepth)) {
			slices.push(current)
			current = []
			depth = new Map()
		}
		depth.set(event.id, own(depth))
		current.push(event)
	}
	if (current.length > 0) slices.push(current)
	return slices
}

/**
 * Take chains in order until the budget is spent.
 *
 * Shared by every store so the budget means the same thing everywhere; the KV
 * store applies the same rule to index entries before materialising, the
 * others apply it to chains they have already built.
 *
 * **Example** (A batch within its budget)
 *
 * ```ts
 * import { takeWithinBudget } from "causalog/store/authoring"
 *
 * const chains = [["a"], ["b", "c"], ["d", "e", "f"]]
 *
 * export const batch = takeWithinBudget(chains, (chain) => chain.length, { maxEvents: 4 }) // [["a"], ["b", "c"]]
 * // The first chain always goes, whatever its size: a chain is never split.
 * export const first = takeWithinBudget(chains.slice(2), (chain) => chain.length, { maxEvents: 2 }) // [["d", "e", "f"]]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const takeWithinBudget = <A>(
	items: Iterable<A>,
	size: (item: A) => number,
	options: PendingChainsOptions | undefined
): A[] => {
	const maxChains = options?.maxChains ?? Number.POSITIVE_INFINITY
	const maxEvents = options?.maxEvents ?? Number.POSITIVE_INFINITY
	const taken: A[] = []
	let events = 0
	for (const item of items) {
		if (taken.length >= maxChains) break
		const n = size(item)
		if (taken.length > 0 && events + n > maxEvents) break
		taken.push(item)
		events += n
	}
	return taken
}

/** A fold rather than `Math.min(...)`: one chain can be the whole backlog. */
const eventBounds = (events: ReadonlyArray<PersistedEvent>): ChainBounds =>
	events.reduce(
		(b, e) => {
			const t = DateTime.toEpochMillis(e.occurredAt)
			return { first: Math.min(b.first, t), last: Math.max(b.last, t) }
		},
		{ first: Number.POSITIVE_INFINITY, last: Number.NEGATIVE_INFINITY }
	)

/**
 * A chain's event-time span.
 *
 * **Example** (The time span of a pending chain)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { chainBounds } from "causalog/store/authoring"
 * import { SyncQueue } from "causalog/sync-ports"
 * import { BookAdded, library } from "./library.js"
 *
 * export const spans = Effect.gen(function* () {
 *   yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })
 *   const chains = yield* (yield* SyncQueue).getPendingChains("desk-1")
 *   return chains.map(chainBounds) // [{ first, last }]: one event, so `first` is `last`, in epoch ms
 * }).pipe(Actor.asSystem("desk"), Effect.provide(Memory.layer(library)))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const chainBounds = (chain: EventChain): ChainBounds => eventBounds(chain.events)

/**
 * Post-hoc selection, for stores that build every chain anyway.
 *
 * **Example** (The pending chains of December, two at most)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { selectPendingChains } from "causalog/store/authoring"
 * import { SyncQueue } from "causalog/sync-ports"
 *
 * const from = Date.parse("2026-12-01")
 * const to = Date.parse("2027-01-01")
 *
 * export const december = Effect.map(Effect.service(SyncQueue), (queue) => queue.getPendingChains("desk-1")).pipe(
 *   Effect.flatten,
 *   Effect.map((chains) => selectPendingChains(chains, { admit: ({ first }) => first >= from && first < to, maxChains: 2 }))
 * ) // SyncQueue: a store layer (`Memory.layer(library)`) provides it
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const selectPendingChains = (
	chains: ReadonlyArray<EventChain>,
	options: PendingChainsOptions | undefined
): ReadonlyArray<EventChain> => {
	if (options === undefined) return chains
	const admit = options.admit
	const admitted = admit === undefined ? chains : chains.filter((c) => admit(chainBounds(c)))
	return takeWithinBudget(admitted, (c) => c.events.length, options)
}

/** What decides whether a stored event is still to be sent. */
export interface PendingMeta {
	/** Received from a remote: never sent back. */
	readonly isReplicated: boolean
	/** Already acknowledged by the remote. */
	readonly isSynced: boolean
	readonly tag: string
	/** Refused or quarantined by the remote (`SyncOutcome`): never offered again. */
	readonly verdict?: "Refused" | "Quarantined" | null | undefined
}

/**
 * The one pending predicate: an event is pending when this store authored it,
 * the remote has neither acknowledged, refused nor quarantined it, and its tag
 * is not local-only (see `LocalOnlyOptions`). SQLite's SQL `WHERE` clauses
 * spell the same rule.
 */
export const isPending = (meta: PendingMeta, localOnly: ReadonlySet<string>): boolean =>
	!meta.isReplicated && !meta.isSynced && meta.verdict == null && !localOnly.has(meta.tag)

/**
 * The pending rows a filter selects (`isSeed`), with their pending ancestors
 * (`flatIdsOf`, transitive), in the order given: what `getPendingChains`
 * builds chains from when `PendingChainsOptions.filter` is set. Every store
 * decides `isSeed` with its own filter evaluation.
 */
export const closeOverPendingAncestors = <A>(
	rows: ReadonlyArray<A>,
	idOf: (row: A) => string,
	flatIdsOf: (row: A) => ReadonlyArray<string>,
	isSeed: (row: A) => boolean
): ReadonlyArray<A> => {
	const keep = new Set<string>()
	for (const row of rows) {
		if (!isSeed(row)) continue
		keep.add(idOf(row))
		for (const id of flatIdsOf(row)) keep.add(id)
	}
	return rows.filter((row) => keep.has(idOf(row)))
}

export interface BuildPendingChainsOptions extends PendingChainsOptions {
	/** Stamped on every chain built. */
	readonly origin: string
	/**
	 * What the window and the budget count.
	 *
	 * - `"chain"` (default): the chains, once built (`selectPendingChains`).
	 * - `"component"`: the causal components of the rows (rows linked by a
	 *   backlink between two pending rows, transitively), before any chain is
	 *   built; the chains are then built from the admitted rows only. This is
	 *   the key-value store's bounded selection, kept for its 0.2 rebuild: a
	 *   store whose rows are cheap to group but costly to materialise can
	 *   stop before reading what it would throw away.
	 */
	readonly budgetBy?: "chain" | "component"
}

/** A row's pending parents, in backlink order. */
const pendingParents = (event: PersistedEvent, pendingIds: ReadonlySet<string>): string[] =>
	Object.values(event.backlinks as Record<string, string>).filter((id) => pendingIds.has(id))

/** Causal components of `rows`, each in row order, ordered by their first row. */
const pendingComponents = (rows: ReadonlyArray<PersistedEvent>): PersistedEvent[][] => {
	const parent = new Map<string, string>(rows.map((e) => [e.id, e.id]))
	const find = (id: string): string => {
		let root = id
		for (;;) {
			const next = parent.get(root)
			if (next === undefined || next === root) break
			root = next
		}
		// Path compression: later finds on this branch are one hop.
		let node = id
		while (node !== root) {
			const next = parent.get(node)
			if (next === undefined) break
			parent.set(node, root)
			node = next
		}
		return root
	}
	for (const row of rows) {
		for (const parentId of Object.values(row.backlinks as Record<string, string>)) {
			if (!parent.has(parentId)) continue
			const a = find(row.id)
			const b = find(parentId)
			if (a !== b) parent.set(a, b)
		}
	}
	const components = new Map<string, PersistedEvent[]>()
	for (const row of rows) {
		const root = find(row.id)
		const members = components.get(root)
		if (members === undefined) components.set(root, [row])
		else members.push(row)
	}
	return [...components.values()]
}

/** The rows of the components the window admits and the budget takes, in row order. */
const selectByComponent = (
	rows: ReadonlyArray<PersistedEvent>,
	options: PendingChainsOptions
): ReadonlyArray<PersistedEvent> => {
	const admit = options.admit
	const admitted = pendingComponents(rows).filter(
		(members) => admit === undefined || admit(eventBounds(members))
	)
	const kept = new Set(takeWithinBudget(admitted, (m) => m.length, options).flat())
	return rows.filter((row) => kept.has(row))
}

/**
 * Group pending events into ready-to-send chains: the one pending-chain
 * builder of every store.
 *
 * `rows` are the pending events in queue order (sequence order). A root is a
 * row none of whose parents is pending; from each root, in row order, the
 * rows reachable forward through pending children not yet taken form one
 * chain, ordered parents first (Kahn's algorithm, ties in discovery order).
 * Every chain gets a fresh id, `createdAt` now and `options.origin`; then
 * the window and the budget apply (`budgetBy`).
 */
export const buildPendingChains = (
	rows: ReadonlyArray<PersistedEvent>,
	options: BuildPendingChainsOptions
): Effect.Effect<ReadonlyArray<EventChain>> =>
	Effect.gen(function* () {
		const byComponent = options.budgetBy === "component"
		const selected = byComponent ? selectByComponent(rows, options) : rows
		if (selected.length === 0) return []

		const pendingIds = new Set<string>(selected.map((e) => e.id))
		const eventsById = new Map<string, PersistedEvent>(selected.map((e) => [e.id, e]))
		const childrenOf = new Map<string, string[]>()

		// Parent → child adjacency among pending rows.
		for (const event of selected) {
			for (const parentId of pendingParents(event, pendingIds)) {
				const children = childrenOf.get(parentId) ?? []
				children.push(event.id)
				childrenOf.set(parentId, children)
			}
		}

		// Roots: rows whose parents are all outside the pending set.
		const roots: string[] = selected
			.filter((event) => pendingParents(event, pendingIds).length === 0)
			.map((event) => event.id)

		const visited = new Set<string>()
		const groups: PersistedEvent[][] = []

		for (const rootId of roots) {
			if (visited.has(rootId)) continue

			// Forward BFS from the root over children not yet taken.
			const componentIds: string[] = []
			const queue = [rootId]
			while (queue.length > 0) {
				const current = queue.shift()
				if (current === undefined) break
				if (visited.has(current)) continue
				visited.add(current)
				componentIds.push(current)
				for (const childId of childrenOf.get(current) ?? []) {
					if (!visited.has(childId)) queue.push(childId)
				}
			}

			// Topological sort within the chain (Kahn's algorithm).
			const inDegree = new Map<string, number>()
			const componentSet = new Set(componentIds)
			for (const id of componentIds) inDegree.set(id, 0)
			for (const id of componentIds) {
				for (const childId of childrenOf.get(id) ?? []) {
					if (componentSet.has(childId)) {
						inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1)
					}
				}
			}

			const sorted: PersistedEvent[] = []
			const topoQueue = componentIds.filter((id) => inDegree.get(id) === 0)
			while (topoQueue.length > 0) {
				const id = topoQueue.shift()
				if (id === undefined) break
				const event = eventsById.get(id)
				if (event === undefined) continue
				sorted.push(event)
				for (const childId of childrenOf.get(id) ?? []) {
					if (!componentSet.has(childId)) continue
					const deg = (inDegree.get(childId) ?? 1) - 1
					inDegree.set(childId, deg)
					if (deg === 0) topoQueue.push(childId)
				}
			}

			if (sorted.length > 0) groups.push(...sliceChain(sorted, options.maxChainEvents, options.maxChainDepth).map((slice) => [...slice]))
		}

		const now = yield* DateTime.now
		const ids = yield* makeUuid7s(groups.length)
		const chains = groups.map(
			(events, i) =>
				({ chainId: ids[i], events, createdAt: now, origin: options.origin }) as EventChain
		)
		return byComponent ? chains : selectPendingChains(chains, options)
	})
