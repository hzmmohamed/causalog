import { Effect } from "effect"

import type { LocalOnlyOptions } from "./LocalOnly.js"
import type { SealedEventRegistry } from "./EventRegistry.js"

/**
 * What a store keeps and what it may let go: its local-only tags
 * ({@link LocalOnlyOptions}) and its negating tags.
 *
 * Every store layer takes these options (`Memory.layer`, `Sqlite.layer`,
 * `Postgres.layer`, `Kv.layer`).
 */
export interface RetentionOptions extends LocalOnlyOptions {
	/**
	 * Tags whose events negate another event: a revocation, a return, a
	 * resolution. `Prunable.deleteEvents` refuses to delete one
	 * (`NEGATES_HELD`) while an event it negates is held and not deleted in
	 * the same call: deleting the revocation alone would make its grant look
	 * live again, turning a refused check into an allowed one.
	 *
	 * A negating event's targets are its backlinks that point at events of a
	 * tag it negates; with no finer declaration today, all of its stored
	 * backlinks count (a backlink `EventRegistry.addBacklink` added later does
	 * not). Deleting the event together with every one of them goes ahead.
	 *
	 * Interim: until the registry declares relations (`revokedBy`, A03, 0.4)
	 * the store is told which tags negate. In 0.4 the option disappears into
	 * the policy (A07), derived from relation declarations. Defaults to none.
	 */
	readonly negatingTags?: ReadonlyArray<string>
}

/**
 * The store's negating set, checked against the registry once, at layer
 * construction. Dies when a tag is not in the registry: a typo would
 * silently let a revocation be pruned while its grant stays.
 */
export const resolveNegatingTags = (
	registry: SealedEventRegistry,
	options: RetentionOptions | undefined
): Effect.Effect<ReadonlySet<string>> => {
	const tags = new Set(options?.negatingTags ?? [])
	const unknown = [...tags].filter((tag) => registry.events[tag] === undefined)
	return unknown.length > 0
		? Effect.die(new Error(`negatingTags names tags this registry does not define: ${unknown.join(", ")}`))
		: Effect.succeed(tags)
}
