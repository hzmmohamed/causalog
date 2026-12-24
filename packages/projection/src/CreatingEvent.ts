/**
 * The creating-event rule (review round 1 B-09): a registry check.
 *
 * The intent algebra is order-independent (`Combine.ts`,
 * `internal/ModelTable.ts`): an upsert that reaches a row before its creating
 * intent makes a shadow row, and the creating intent completes it. The emitter
 * stores shadow rows on tombstoned tables (`Tombstone.ts`); on a plain
 * one it counts the write as a miss. The check names where a shadow row can
 * arise, which is still worth knowing (it stays hidden until its creation
 * arrives): a declared projector never makes one when no intent can reach a
 * row before its creation: every tag that writes a table
 * without creating its row must have one of the table's creating tags in the
 * ancestor closure of every event it can have, through required backlinks
 * alone. Arrival is causal (an event arrives after its ancestors), so the
 * creating event then always comes first.
 *
 * The check is per tag: that the key a handler writes is the row its
 * ancestor created is the handler's part, which no registry can see.
 *
 * Not exported by any published entry point (DR-15).
 *
 * @internal
 */
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { backlinkTargets, isOptionalBacklink } from "../../causalog/src/EventRegistry.js"
import type { SealedEventRegistry } from "../../causalog/src/EventRegistry.js"
import type { TableName } from "./Intent.js"

/** Which tags create a table's rows (intents carrying `insert`) and which only write them. */
export interface TableWriters {
	readonly table: TableName
	readonly creates: ReadonlyArray<string>
	readonly writes: ReadonlyArray<string>
}

/** A writing tag some of whose events need not descend from a creating event. */
export interface CreatingEventViolation {
	readonly table: TableName
	readonly tag: string
	readonly creates: ReadonlyArray<string>
	/** Why: the tag is not registered, or no required path reaches a creating tag. */
	readonly reason: "UNKNOWN_TAG" | "NOT_DESCENDED"
	readonly message: string
}

/**
 * Does every event of `tag` have one of `targets` in its closure (itself
 * included)? True when `tag` is a target, or some required backlink of it has
 * only targets that do (each member of a union, since the parent may be any).
 * Optional backlinks never count. Cycles in the tag graph count as no.
 */
export const alwaysDescendsFrom = (
	registry: SealedEventRegistry,
	tag: string,
	targets: ReadonlyArray<string>
): boolean => {
	const memo = new Map<string, boolean>()
	const visit = (t: string, path: ReadonlySet<string>): boolean => {
		if (Arr.contains(targets, t)) return true
		const known = memo.get(t)
		if (known !== undefined) return known
		if (path.has(t)) return false
		const definition = registry.events[t]
		if (definition === undefined) return false
		const next = new Set(path).add(t)
		const result = Object.values(definition.backlinks as Record<string, unknown>).some(
			(backlink) =>
				!isOptionalBacklink(backlink) &&
				backlinkTargets(backlink).length > 0 &&
				backlinkTargets(backlink).every((parent) => visit(parent, next))
		)
		memo.set(t, result)
		return result
	}
	return visit(tag, new Set())
}

/**
 * The violations of the creating-event rule: empty means every declared
 * table's result is order-independent by construction.
 */
export const check = (
	registry: SealedEventRegistry,
	tables: ReadonlyArray<TableWriters>
): ReadonlyArray<CreatingEventViolation> =>
	Arr.flatMap(tables, ({ table, creates, writes }) =>
		Arr.flatMap(Arr.sort(Arr.dedupe(writes) as ReadonlyArray<string>, Order.String), (tag: string): ReadonlyArray<CreatingEventViolation> =>
			registry.events[tag] === undefined
				? [
						{
							table,
							tag,
							creates,
							reason: "UNKNOWN_TAG",
							message: `${table}: ${tag} is not a registered tag`,
						},
					]
				: alwaysDescendsFrom(registry, tag, creates)
					? []
					: [
							{
								table,
								tag,
								creates,
								reason: "NOT_DESCENDED",
								message: `${table}: an event of ${tag} can arrive before the row's creation (${creates.length === 0 ? "no creating tag" : creates.join(" | ")}): no required backlink path from ${tag} reaches it`,
							},
						]
		)
	)

/** Whether the declared tables are order-independent by construction. */
export const byConstruction = (
	registry: SealedEventRegistry,
	tables: ReadonlyArray<TableWriters>
): boolean => check(registry, tables).length === 0
