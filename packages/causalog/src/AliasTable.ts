/**
 * The alias table (`docs/architecture/evolution.md`
 * §5, DR-24): after a history rewrite is swapped into a store, every id it
 * changed stays resolvable. `getById(old)` answers the event that replaced it,
 * with `aliasOf: old`.
 *
 * Every store keeps, beside its events:
 *
 * - its **rewrites**, in the order they were applied (the store's layout
 *   record names each: its id, its transform's name, when it was applied and
 *   how many ids it changed); a store's **alias-map version** is how many it
 *   holds, which the hub announces in the sync handshake;
 * - its **aliases**: per rewrite, `old → new` for every id it changed. A
 *   rewrite's aliases name ids of the history it rewrote, so an id changed by
 *   two rewrites resolves in two steps (`resolve` follows them).
 *
 * `swap` replaces the store's history with a rewrite's, in place: the new
 * events it does not hold are stored, each new event inherits the sync state
 * of the event it replaces (an event authored here and still pending stays
 * pending under its new id, and is pushed under it), the replaced events go,
 * and the aliases and the rewrite's record are written. It is idempotent by
 * the rewrite's id: a rewrite already recorded changes nothing.
 *
 * @module
 */
import { Context, Effect, Option } from "effect"

import type { ReplicatedEventRefused } from "./Replication.js"
import type { StorageFailure } from "./StoreErrors.js"
import type { FetchEventResponse } from "./SyncPorts.js"

/**
 * One rewrite applied to a store, as its layout record names it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface RewriteRecord {
	/** The rewrite's id: the same on the hub and on every device that applied it. */
	readonly id: string
	/** Its transform's name (`Rewrite.transform`). */
	readonly transform: string
	/** When it was applied where it was first applied (the hub), in epoch milliseconds. */
	readonly appliedAt: number
	/** How many ids it changed here. */
	readonly aliases: number
}

/**
 * What {@link AliasTable}'s `swap` takes: a rewrite's id and record, its whole new history and its id map.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SwapRequest {
	readonly id: string
	readonly transform: string
	readonly appliedAt: number
	/** The whole new history, parents first, as `insertReplicatedEvent` takes it. */
	readonly events: ReadonlyArray<FetchEventResponse>
	/** `old → new` for every id the rewrite changed. */
	readonly aliases: ReadonlyMap<string, string>
}

/**
 * What a `swap` did.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SwapResult {
	/** The rewrite's record, as the store holds it. */
	readonly record: RewriteRecord
	/** `false` when the store had recorded the rewrite already: nothing changed. */
	readonly applied: boolean
	/** New events stored. */
	readonly inserted: number
	/** Replaced events removed. */
	readonly removed: number
}

/**
 * The alias table of a store (see the module's comment). Every store layer provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class AliasTable extends Context.Service<
	AliasTable,
	{
		/**
		 * The id an aliased id stands for now, following every rewrite that
		 * changed it; none when no rewrite changed `id`.
		 */
		readonly resolve: (id: string) => Effect.Effect<Option.Option<string>, StorageFailure>
		/** The rewrites applied to this store, oldest first; their count is its alias-map version. */
		readonly rewrites: () => Effect.Effect<ReadonlyArray<RewriteRecord>, StorageFailure>
		/** The aliases one rewrite recorded here (`[old, new]`); none for a rewrite the store does not hold. */
		readonly aliasesOf: (
			rewriteId: string
		) => Effect.Effect<ReadonlyArray<readonly [string, string]>, StorageFailure>
		/** Replaces the store's history with the rewrite's (see the module's comment). */
		readonly swap: (
			rewrite: SwapRequest
		) => Effect.Effect<SwapResult, StorageFailure | ReplicatedEventRefused>
	}
>()("causalog/AliasTable") {}

// ============================================================================
// What every store shares
// ============================================================================

/** At most this many rewrites are followed from one id (a cycle of aliases ends here). */
export const MAX_ALIAS_STEPS = 64

/**
 * `resolve` over a store's one-step lookup (the newest alias of an id): follows
 * it until an id with no alias, at most {@link MAX_ALIAS_STEPS} steps.
 */
export const followAliases =
	<E>(step: (id: string) => Effect.Effect<Option.Option<string>, E>) =>
	(id: string): Effect.Effect<Option.Option<string>, E> =>
		Effect.gen(function* () {
			let current = id
			let found = false
			for (let i = 0; i < MAX_ALIAS_STEPS; i++) {
				const next = yield* step(current)
				if (Option.isNone(next) || next.value === current) break
				current = next.value
				found = true
			}
			return found ? Option.some(current) : Option.none()
		})

/** What a store does for one `swap`, given which ids it holds ({@link swapSteps}). */
export interface SwapSteps {
	/** The new events the store does not hold, in the rewrite's order (parents first). */
	readonly insert: ReadonlyArray<FetchEventResponse>
	/** Per new event inserted: the held event it replaces, whose sync state it takes. */
	readonly inherits: ReadonlyMap<string, string>
	/** Held ids the rewrite replaced and does not keep. */
	readonly remove: ReadonlyArray<string>
	/** The aliases to record, in a stable order. */
	readonly aliases: ReadonlyArray<readonly [string, string]>
}

/**
 * The steps of a `swap` on a store that holds the ids `held` says it does:
 * every store computes them the same way and writes them its own way.
 */
export const swapSteps = (rewrite: SwapRequest, held: (id: string) => boolean): SwapSteps => {
	const keep = new Set(rewrite.events.map((event) => event.id as string))
	const insert: Array<FetchEventResponse> = []
	const inserting = new Set<string>()
	for (const event of rewrite.events) {
		const id = event.id as string
		if (inserting.has(id) || held(id)) continue
		inserting.add(id)
		insert.push(event)
	}
	const inherits = new Map<string, string>()
	const remove: Array<string> = []
	const aliases: Array<readonly [string, string]> = []
	for (const [oldId, newId] of rewrite.aliases) {
		aliases.push([oldId, newId])
		if (!held(oldId)) continue
		if (inserting.has(newId) && !inherits.has(newId)) inherits.set(newId, oldId)
		if (!keep.has(oldId)) remove.push(oldId)
	}
	return { insert, inherits, remove, aliases }
}

/** A rewrite record as the stores keep it: JSON. */
export const encodeRewriteRecord = (record: RewriteRecord): string => JSON.stringify(record)

/** A stored rewrite record. */
export const decodeRewriteRecord = (raw: string): RewriteRecord => {
	const record = JSON.parse(raw) as RewriteRecord
	return { id: record.id, transform: record.transform, appliedAt: record.appliedAt, aliases: record.aliases }
}

/** The table a SQL store keeps its aliases in: `<table>_aliases`. */
export const aliasesTableOf = (table: string): string => `${table}_aliases`

/**
 * The alias table's DDL (Postgres and SQLite alike): one row per id a rewrite
 * changed, keyed by the old id and the rewrite's number in the store's order
 * (1, 2, …), so the newest alias of an id is one index read.
 */
export const aliasesTableDdl = (name: string, quote: (identifier: string) => string): string =>
	`CREATE TABLE IF NOT EXISTS ${quote(name)} (
		old_id TEXT NOT NULL,
		rewrite INTEGER NOT NULL,
		new_id TEXT NOT NULL,
		PRIMARY KEY (old_id, rewrite)
	)`

/** The meta-table key of the `n`th rewrite's record (1, 2, …), in a SQL store's layout record. */
export const rewriteMetaKey = (n: number): string => `rewrite:${String(n).padStart(6, "0")}`

/** The meta-table key prefix of every rewrite record. */
export const REWRITE_META_PREFIX = "rewrite:"
