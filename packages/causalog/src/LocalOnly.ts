import { Effect } from "effect"

import { backlinkTargets } from "./EventRegistry.js"

import type { AnyRegistry } from "./EventRegistry.js"

/**
 * Local-only tags: events this store keeps and never sends.
 *
 * Events of these tags are appended, read, queried, subscribed to and folded
 * like any other. They are never pending: `SyncQueue.getPendingChains` and
 * the pending counts of `SyncStatus.syncProgress` leave them out, and
 * `SyncQueue.recordSyncOutcome` ignores their ids. The device's own working state (an interview draft, a
 * reading it took from the server) is the case: a fact the phone folds over
 * that is not the hub's to hold.
 *
 * Upper bound: the set is a handful of tags (two today), checked by `Set.has`
 * per event, so the exclusion costs nothing on a 150k-event phone store.
 *
 * @since 0.1.0
 * @experimental
 */
export interface LocalOnlyOptions {
	readonly localOnlyTags?: ReadonlyArray<string>
}

/**
 * The store's local-only set, checked against the registry once, at layer
 * construction.
 *
 * Dies when a tag is not in the registry (a typo would silently push the
 * events it meant to keep) or when any registry event backlinks a local-only
 * tag: a pushed child would carry a parent the hub never receives, and earn a
 * `ParentUnavailable` on every attempt.
 *
 * **Example** (Tags a device keeps and never sends)
 *
 * ```ts
 * import { resolveLocalOnlyTags } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * // No event backlinks a return, so returns may stay on the device.
 * export const kept = resolveLocalOnlyTags(library, { localOnlyTags: ["BookReturned"] }) // Set {"BookReturned"}
 * // `["BookAdded"]` dies: a loan backlinks a book, so it would reach the hub without its parent.
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const resolveLocalOnlyTags = (
	registry: AnyRegistry,
	options: LocalOnlyOptions | undefined
): Effect.Effect<ReadonlySet<string>> => {
	const tags = new Set(options?.localOnlyTags ?? [])
	if (tags.size === 0) return Effect.succeed(tags)

	const unknown = [...tags].filter((tag) => registry.events[tag] === undefined)
	if (unknown.length > 0) {
		return Effect.die(
			new Error(`localOnlyTags names tags this registry does not define: ${unknown.join(", ")}`)
		)
	}

	const offending = Object.entries(registry.events).flatMap(([tag, definition]) =>
		Object.entries(definition.backlinks).flatMap(([key, target]) =>
			backlinkTargets(target)
				.filter((parent) => tags.has(parent))
				.map((parent) => `${tag}.${key} -> ${parent}`)
		)
	)
	return offending.length > 0
		? Effect.die(
				new Error(
					`A local-only event is never sent, so no event may backlink one (its child would reach the hub without its parent): ${offending.join(", ")}`
				)
			)
		: Effect.succeed(tags)
}
