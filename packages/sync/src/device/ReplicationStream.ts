/**
 * ReplicationStream — a declarative, parameterized replication selection.
 *
 * A selection is a kit filter (`Filter` from `Model.kit`) built from
 * parameters; its descriptor is **pure data**: a name, and the seeds the
 * filter's leaves give on the wire. It knows nothing about stores, transports,
 * or effects. Executing one against a remote is the {@link Replicator}'s job —
 * the descriptor is the *description*, and the same description runs over any
 * transport that can implement the `Hub` port.
 *
 * ```ts
 * import { Model } from "causalog"
 * import { ReplicationStream } from "@causalog/sync/device"
 *
 * const { Filter, Id } = Model.kit(library)
 * const MemberId = Id("MemberRegistered")
 *
 * const memberLoans = ReplicationStream.define("memberLoans", (p: { member: typeof MemberId.Type }) =>
 *   Filter.tag("BookLoaned").tracesTo(p.member, { anyRole: "MemberRegistered" })
 * )
 *
 * const d = memberLoans({ member })   // inert value
 * ```
 *
 * The wire carries a union of leaves, each a tag, a payload predicate and the
 * ids its events trace to by any path. A filter it cannot carry is refused when
 * the selection is made ({@link SelectionNotCarried}), never widened.
 *
 * ## Why the key is derived rather than structural
 *
 * `Data.struct`/`Data.Class` give structural `Equal`, but **field-wise via
 * `Equal.equals`** — a plain `readonly string[]` compares by reference. Seeds
 * are full of id arrays (`tracesTo: { MemberRegistered: [id] }`), so two
 * descriptors built from equal-but-distinct arrays would not be `Equal`, which
 * is exactly the `Atom.family` refetch-loop footgun.
 *
 * So identity is a **content address of the canonical seed set** instead. One
 * derivation, three uses: the `Atom.family` key (a plain string, always
 * structurally equal), the stream-state persistence key, and `filterKey` as the
 * p2p replication design defines it — the same value a future connection-based
 * implementation would put on the wire.
 *
 * @module
 */
import { Data, Schema as S } from "effect"

import { hashCanonical } from "causalog/store/authoring"
import { lineageConditions, lineageIds } from "causalog/internal"

import type { FilterExpr, LineageEventFilter, SealedEventRegistry } from "causalog/store"
import type { LineageIds } from "causalog/store/authoring"
import type { StreamSeed } from "causalog/sync-ports"

// ============================================================================
// Wire-shaped seed
// ============================================================================

/**
 * A seed filter in the shape the RPC layer and the key derivation both want:
 * tag, payload predicate, and tag-keyed lineage reachability. Declared once,
 * as `SeedFilterSchema` (`SyncPorts.ts`).
 */
export type { StreamSeed } from "causalog/sync-ports"

/**
 * Normalize a seed so that semantically-equal seeds canonicalize identically:
 * `tracesTo` id arrays are sets, so their order is not meaningful and must not
 * affect the key.
 */
const canonicalizeSeed = (seed: StreamSeed): StreamSeed => ({
	eventTag: seed.eventTag,
	payloadPredicate: seed.payloadPredicate ?? true,
	tracesTo: Object.fromEntries(
		Object.entries(seed.tracesTo).map(([tag, ids]) => [tag, [...ids].sort()])
	),
})

/**
 * Content address of a single seed.
 *
 * Deliberately per *seed* rather than per selection: seeds are counted
 * independently by the liveness probe, so adding one seed to a selection must not
 * invalidate the recorded counts of the others.
 */
export const deriveSeedKey = (seed: StreamSeed): string => hashCanonical(canonicalizeSeed(seed))

/**
 * Derive the content address of a selection. Seeds are a *set*, so they are sorted
 * by their own canonical form before hashing — `[a, b]` and `[b, a]` name the
 * same selection and must produce the same key.
 */
export const deriveStreamKey = (name: string, seeds: ReadonlyArray<StreamSeed>): StreamKey => {
	const canonical = seeds
		.map(canonicalizeSeed)
		.map((s) => JSON.stringify([s.eventTag, s.payloadPredicate, s.tracesTo]))
		.sort()
	return hashCanonical({ name, seeds: canonical }) as StreamKey
}

/**
 * A selection's content address. Stable across stores, processes, and time.
 */
export type StreamKey = string & { readonly StreamKey: unique symbol }

// ============================================================================
// Descriptor
// ============================================================================

/**
 * An instantiated replication selection — inert data.
 *
 * `Data.Class` gives it ergonomic `Equal`/`Hash`, but nothing indexes on that:
 * everything keys on {@link ReplicationStreamDescriptor.key}.
 */
export class ReplicationStreamDescriptor extends Data.Class<{
	/** Human-readable selection name — diagnostics and logs only. */
	readonly name: string
	/** The seeds this selection resolves to, in wire shape. */
	readonly seeds: ReadonlyArray<StreamSeed>
	/** Content address of `{ name, seeds }` — the identity of this selection. */
	readonly key: StreamKey
}> {
	toString(): string {
		return `${this.name}@${this.key.slice(0, 12)}`
	}
}

/** What part of a filter the wire cannot carry. */
export type SelectionPart = "role path" | "ids" | "and" | "occurredAt"

const PART_WHY: Record<SelectionPart, string> = {
	"role path": "the wire sends each ancestor path-free, so the leaf would match the ancestor through any path",
	ids: "the wire has no field for them, so the leaf would match every event of its tag",
	and: "the wire sends a union of leaves, so the parts would each match on their own",
	occurredAt: "the wire has no field for the window, so the leaf would match outside it",
}

/**
 * A replication selection's filter has a part the wire cannot carry: a leaf
 * with a role path (`tracesTo(id, { via })`), a leaf by `ids`, an `and`, or an
 * `occurredAt` window. Thrown when the selection is made (its parameters
 * given), before any request: carried without that part, the selection would
 * fetch more than it names. Write the leaf path-free
 * (`tracesTo(id, { anyRole: … })`), as an `or` of leaves, or fetch known events
 * by id.
 */
export class SelectionNotCarried extends S.TaggedError<SelectionNotCarried>()("SelectionNotCarried", {
	/** The selection's name. */
	selection: S.String,
	/** The part the wire cannot carry. */
	part: S.Literals(["role path", "ids", "and", "occurredAt"]),
	/** The tag of the leaf that has it (an `and`: its tags). */
	eventTag: S.String,
}) {
	get message(): string {
		return `replication selection "${this.selection}": the wire cannot carry the ${this.part} of ${this.eventTag} (${PART_WHY[this.part]})`
	}
}

/**
 * Convert one leaf of a selection's filter into the wire-shaped seed the
 * descriptor stores. The typed filter is what callers build (it carries
 * registry-checked tags and lineage); the seed is what hashes and what crosses
 * the wire.
 *
 * A leaf the wire cannot carry exactly is refused ({@link SelectionNotCarried}),
 * never widened: one by `ids`, one with a role path, one with an `occurredAt`
 * window.
 */
export const seedOf = (filter: LineageEventFilter<SealedEventRegistry>, selection = "seed"): StreamSeed => {
	const refuse = (part: SelectionPart) => {
		throw new SelectionNotCarried({ selection, part, eventTag: filter.eventTag })
	}
	const lineage = filter.lineage as Record<string, LineageIds | undefined>
	if (filter.ids !== undefined) refuse("ids")
	if (lineageConditions(lineage).some((condition) => condition.via !== undefined)) refuse("role path")
	if (filter.occurredAt !== undefined) refuse("occurredAt")
	return {
		eventTag: filter.eventTag,
		payloadPredicate: filter.payloadPredicate ?? true,
		tracesTo: Object.fromEntries(Object.entries(lineage).map(([tag, entry]) => [tag, lineageIds({ [tag]: entry })])),
	}
}

/** The leaves of a selection's filter: itself, or the parts of its `or`s; an `and` is refused. */
const leavesOf = (
	selection: string,
	filter: FilterExpr<SealedEventRegistry>
): ReadonlyArray<LineageEventFilter<SealedEventRegistry>> => {
	switch (filter._tag) {
		case "LineageEventFilter":
			return [filter]
		case "FilterOr":
			return filter.filters.flatMap((part) => leavesOf(selection, part))
		case "FilterAnd":
			throw new SelectionNotCarried({ selection, part: "and", eventTag: filter.eventTags.join(", ") })
	}
}

/** The descriptor of `filters`' union under `name`; no filter selects everything (the residual push stream). */
const descriptorOf = (
	name: string,
	filters: ReadonlyArray<FilterExpr<SealedEventRegistry>>
): ReplicationStreamDescriptor => {
	const seeds = filters.flatMap((filter) => leavesOf(name, filter)).map((leaf) => seedOf(leaf, name))
	return new ReplicationStreamDescriptor({ name, seeds, key: deriveStreamKey(name, seeds) })
}

/**
 * Define a parameterized replication selection: a kit filter built from its
 * parameters (`Filter` from `Model.kit`), a leaf or an `or` of leaves.
 *
 * Returns a function from parameters to a descriptor. Call it wherever the
 * parameters become known — the result is a value, so building it costs
 * nothing and commits to nothing. A filter the wire cannot carry throws
 * {@link SelectionNotCarried} there.
 *
 * @example
 * ```ts
 * const memberLoans = ReplicationStream.define("memberLoans", (p: { member: typeof MemberId.Type }) =>
 *   Filter.tag("BookLoaned").tracesTo(p.member, { anyRole: "MemberRegistered" })
 * )
 * ```
 */
export const define =
	<P, Reg extends SealedEventRegistry = SealedEventRegistry>(name: string, build: (params: P) => FilterExpr<Reg>) =>
	(params: P): ReplicationStreamDescriptor =>
		descriptorOf(name, [build(params) as FilterExpr<SealedEventRegistry>])

/**
 * Define a selection that takes no parameters: the union of `filters`, each
 * checked as {@link define} checks its filter.
 *
 * The degenerate-but-important case is the **residual** push stream: no
 * filters at all, meaning "every pending event." It is deliberately
 * expressible as an ordinary descriptor so the push scheduler needs no special
 * case for it.
 *
 * @example
 * ```ts
 * export const allPending = ReplicationStream.constant("allPending", [])
 * ```
 */
export const constant = <Reg extends SealedEventRegistry = SealedEventRegistry>(
	name: string,
	filters: ReadonlyArray<FilterExpr<Reg>>
): ReplicationStreamDescriptor => descriptorOf(name, filters as ReadonlyArray<FilterExpr<SealedEventRegistry>>)

/**
 * True when a descriptor selects everything — no seeds, no filter.
 *
 * The residual stream is the one selection whose closure step is a no-op, because
 * nothing was excluded for the closure to repair.
 */
export const isUnfiltered = (d: ReplicationStreamDescriptor): boolean => d.seeds.length === 0
