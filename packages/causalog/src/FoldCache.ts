/**
 * Fold-state caches at a frontier (`docs/architecture/queries.md` §11):
 * "cache fold states, never answers"
 * (`docs/history/2026-10-28-read-side-without-postgres-and-plan-algebra.md` §4).
 *
 * An entry is a fold's incremental state ({@link Incremental}) and the store
 * position it is the state at, keyed by the query's fingerprint, its fold and
 * its parameters: a function of the log up to that frontier and of the key,
 * and of nothing else (not the viewer, not the time of the request). It is
 * never invalidated, only advanced: `Queries.run` with a cache in context reads
 * only the sources' events after the entry's frontier and folds them in.
 *
 *     Queries.run(OpenLoans, { book }).pipe(Effect.provide(Queries.FoldCache.layerMemory()))
 *
 * `FoldCache` is a port: {@link FoldCache.layerMemory} keeps entries in process; a
 * store may keep them elsewhere by implementing {@link FoldCacheShape}.
 *
 * @module
 */
import { Context, Effect, Layer, Option, Schema as S } from "effect"

import { queryFingerprint } from "./Deployment.js"
import { hashCanonical } from "./EventHash.js"

import type { Fold } from "./Fold.js"
import type { Position } from "./Position.js"
import type { AnyQuery } from "./QueryRegistry.js"

/**
 * One cached state: a fold's incremental state as of `frontier`.
 *
 * @since 0.1.0
 * @public
 */
export interface FoldCacheEntry {
	/** The fold's incremental state, opaque to the cache. */
	readonly state: unknown
	/** The store position the state includes every source event up to. */
	readonly frontier: Position
}

/**
 * Where fold states are kept. An implementation never fails: one that cannot
 * read an entry answers `None` (a miss), and one that cannot write drops it.
 * Soundness never depends on the cache: a stale or missing entry costs a read,
 * never a wrong answer.
 *
 * @since 0.1.0
 * @public
 */
export interface FoldCacheShape {
	readonly get: (key: string) => Effect.Effect<Option.Option<FoldCacheEntry>>
	readonly set: (key: string, entry: FoldCacheEntry) => Effect.Effect<void>
	readonly delete: (key: string) => Effect.Effect<void>
	/**
	 * Drops every entry. A host that prunes events (`Prunable.deleteEvents`)
	 * clears its cache: a deletion changes the log under a frontier, which no
	 * advancement sees.
	 */
	readonly clear: Effect.Effect<void>
}

/**
 * Options of {@link FoldCache.layerMemory}.
 *
 * @since 0.1.0
 * @public
 */
export interface MemoryFoldCacheOptions {
	/** The most entries kept; the least recently used goes first. Default 10 000. */
	readonly capacity?: number
}

/** An in-process cache: a map kept to `capacity` entries, least recently used evicted first. */
const makeMemory = (options: MemoryFoldCacheOptions = {}): FoldCacheShape => {
	const capacity = Math.max(1, options.capacity ?? 10_000)
	const entries = new Map<string, FoldCacheEntry>()
	return {
		get: (key) =>
			Effect.sync(() => {
				const entry = entries.get(key)
				if (entry === undefined) return Option.none()
				// Most recently used last.
				entries.delete(key)
				entries.set(key, entry)
				return Option.some(entry)
			}),
		set: (key, entry) =>
			Effect.sync(() => {
				entries.delete(key)
				entries.set(key, entry)
				while (entries.size > capacity) entries.delete(entries.keys().next().value!)
			}),
		delete: (key) => Effect.sync(() => void entries.delete(key)),
		clear: Effect.sync(() => entries.clear()),
	}
}

/**
 * The fold cache `Queries.run` uses when it is in context. Without one,
 * `run` answers from scratch, as the reference engine.
 *
 * @since 0.1.0
 * @public
 */
export class FoldCache extends Context.Service<FoldCache, FoldCacheShape>()("causalog/FoldCache") {
	/** A fresh in-process fold cache. */
	static readonly layerMemory = (options?: MemoryFoldCacheOptions): Layer.Layer<FoldCache> =>
		Layer.sync(FoldCache, () => makeMemory(options))

	/** A fresh in-process fold cache, as a value (to share or inspect it). */
	static readonly makeMemory = makeMemory
}

// ============================================================================
// Keys
// ============================================================================

const fingerprints = new WeakMap<AnyQuery, string>()

/** `queryFingerprint`, once per query value: it probes the sources. */
const fingerprintOf = (query: AnyQuery): string => {
	let fingerprint = fingerprints.get(query)
	if (fingerprint === undefined) {
		fingerprint = queryFingerprint(query)
		fingerprints.set(query, fingerprint)
	}
	return fingerprint
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any fold
const incarnations = new WeakMap<Fold<any, any>, number>()
let nextIncarnation = 0

/**
 * A process-local number per fold value. A query's fingerprint does not hash
 * a fold whose logic is a function (`list` of a function, `reduce`), so two
 * queries alike but for their fold would share a fingerprint; the incarnation
 * keeps their states apart, and makes the key one no other process can hit:
 * such a fold's state is never kept beyond one process (DR-76). A fold whose
 * description is data (a reducer, `list` of selectors) is keyed by that
 * description instead, with no incarnation, so a store-kept cache serves
 * every process.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any fold
const incarnationOf = (fold: Fold<any, any>): number => {
	let n = incarnations.get(fold)
	if (n === undefined) {
		n = nextIncarnation++
		incarnations.set(fold, n)
	}
	return n
}

/**
 * The cache key of `query` at `params`: a hash of the query's fingerprint
 * (`Deployment.queryFingerprint`, so a changed definition is a new key), its
 * fold and its encoded parameters. `None` when the parameters do not encode
 * to a canonical value; such a run is not cached.
 */
export const keyOf = (query: AnyQuery, params: unknown): Option.Option<string> => {
	try {
		const encoded = S.encodeUnknownSync(query.params as S.Codec<unknown, unknown>)(params)
		return Option.some(
			hashCanonical({
				foldCache: 1,
				query: fingerprintOf(query),
				fold: query.fold.spec === undefined ? incarnationOf(query.fold) : { spec: query.fold.spec },
				params: encoded,
			})
		)
	} catch {
		return Option.none()
	}
}
