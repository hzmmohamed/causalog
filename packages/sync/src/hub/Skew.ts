/**
 * Registry skew at the hub (`docs/architecture/evolution.md` §2 rules 1
 * and 4): what a device's **recorded** registry knows, judged from the
 * registry builds the hub knows (its own and the published ones), never from
 * what the device claims now.
 *
 * - A build is known by its fingerprint: the hub's registry, and every
 *   published description `Admission.make` was given (`published`). A
 *   fingerprint the hub knows no build of is not trusted: it is judged to
 *   know every deprecation.
 * - A device's recorded registry only moves forward: a presented registry
 *   replaces it only when no tag's revision is lower and it knows every
 *   deprecation the recorded one knew.
 *
 * @internal
 * @module
 */
import { DateTime, Effect } from "effect"
import { Registry } from "causalog"
import { DeviceLedger } from "causalog/sync-ports"

import type { StorageFailure } from "causalog"
import type { DeviceRecord, DeviceRegistry } from "causalog/sync-ports"

/** The registry builds a hub knows, by fingerprint. */
export type KnownBuilds = ReadonlyMap<string, Registry.RegistryDescription>

/** The hub's own registry and the published descriptions, by fingerprint. */
export const knownBuilds = (
	registry: Registry.Any,
	published: ReadonlyArray<Registry.RegistryDescription> = []
): KnownBuilds =>
	new Map([
		...published.map((description) => [Registry.fingerprintOf(description), description] as const),
		[Registry.fingerprint(registry), Registry.describe(registry)] as const,
	])

/** The tags a build deprecates; `"all"` for a fingerprint the hub knows no build of. */
export const deprecationsOf = (known: KnownBuilds, fingerprint: string): ReadonlySet<string> | "all" => {
	const description = known.get(fingerprint)
	return description === undefined
		? "all"
		: new Set(Object.entries(description).flatMap(([tag, d]) => (d.deprecation === null ? [] : [tag])))
}

/**
 * Whether the device's recorded registry knows that `tag` is deprecated
 * (rule 4). A device the hub recorded no registry for is judged as predating
 * every deprecation: its events are facts, and nothing it claimed counts.
 */
export const knowsDeprecation = (known: KnownBuilds, record: DeviceRecord | undefined, tag: string): boolean => {
	if (record?.fingerprint === undefined) return false
	const deprecated = deprecationsOf(known, record.fingerprint)
	return deprecated === "all" || deprecated.has(tag)
}

/** The registry the hub recorded for the device, if any. */
export const recordedOf = (record: DeviceRecord | undefined): DeviceRegistry | undefined =>
	record?.fingerprint === undefined
		? undefined
		: { fingerprint: record.fingerprint, revisions: record.revisions ?? {} }

/**
 * Whether `presented` may replace `recorded`: every revision `recorded` names
 * is at most `presented`'s, and every deprecation `recorded` knows,
 * `presented` knows too.
 */
export const isForward = (known: KnownBuilds, recorded: DeviceRegistry | undefined, presented: DeviceRegistry): boolean => {
	if (recorded === undefined || recorded.fingerprint === presented.fingerprint) return true
	const revisionsForward = Object.entries(recorded.revisions).every(
		([tag, revision]) => (presented.revisions[tag] ?? -1) >= revision
	)
	if (!revisionsForward) return false
	const before = deprecationsOf(known, recorded.fingerprint)
	const after = deprecationsOf(known, presented.fingerprint)
	if (after === "all") return true
	if (before === "all") return false
	return [...before].every((tag) => after.has(tag))
}

/**
 * The registry to record for the device at an acknowledged sync: the one it
 * presented when that moves forward, otherwise the one already recorded
 * (seen again); none when it neither presented nor had one recorded.
 */
export const toRecord = (known: KnownBuilds, record: DeviceRecord | undefined): DeviceRegistry | undefined => {
	const recorded = recordedOf(record)
	const presented = record?.presented
	return presented !== undefined && isForward(known, recorded, presented) ? presented : recorded
}

/**
 * A device's registry as the hub recorded it, and when it last saw it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SeenRegistry extends DeviceRegistry {
	readonly origin: string
	/** When an acknowledged sync last confirmed it, in epoch milliseconds. */
	readonly seenAt: number
}

/**
 * How long a device counts as recently seen by default: 30 days.
 *
 * @since 0.1.0
 * @experimental
 */
export const RECENTLY_SEEN_DAYS = 30

/**
 * The registries the hub recorded for devices seen since `since`, or else
 * in the last `days` days (default 30): what `Deployment.check`'s `devices`
 * check reads as `recorded` (rule 1), as
 * `recorded: (since) => Sync.recentRegistries({ since })`.
 *
 * **Example** (The registries the hub's devices ran last week)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Sync } from "@causalog/sync/hub"
 *
 * export const lastWeek = Effect.gen(function* () {
 *   const seen = yield* Sync.recentRegistries({ days: 7 })
 *   return seen.map(({ origin, fingerprint }) => `${origin}: ${fingerprint}`)
 * })
 * // Effect<ReadonlyArray<string>, StorageFailure, DeviceLedger>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const recentRegistries = (
	options: { readonly since?: DateTime.Utc; readonly days?: number; readonly now?: number } = {}
): Effect.Effect<ReadonlyArray<SeenRegistry>, StorageFailure, DeviceLedger> =>
	Effect.gen(function* () {
		const ledger = yield* DeviceLedger
		const days = options.days ?? RECENTLY_SEEN_DAYS
		const since =
			options.since === undefined
				? (options.now ?? Date.now()) - days * 24 * 60 * 60 * 1000
				: DateTime.toEpochMillis(options.since)
		const records = yield* ledger.seenSince(since)
		return records.flatMap((record): ReadonlyArray<SeenRegistry> =>
			record.fingerprint === undefined || record.seenAt === undefined
				? []
				: [
						{
							origin: record.origin,
							fingerprint: record.fingerprint,
							revisions: record.revisions ?? {},
							seenAt: record.seenAt,
						},
					]
		)
	})
