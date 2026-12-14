/**
 * `Graph.gate`: the pre-deploy checks, owned by the deploy (L07,
 * `docs/architecture/alchemy-integration.md` §3.2). It fails the plan, before
 * anything is applied, on:
 *
 * - **the rule lock** (V09): a locked rule deleted, weakened or downgraded
 *   (`Lock.compare` of `@causalog/testing/laws` against the lock file);
 * - **the domain lint** (R02): a cross-domain link, cycle or rule finding the
 *   baseline file does not accept (`DomainLint.checkDomainMap`);
 * - **registry evolution**: a registry that cannot read what the deployed one
 *   wrote (`Registry.evolution` against the description the last deploy
 *   recorded): a tag removed, a revision lowered, a backlink key or target
 *   removed;
 * - **registry skew** (EV02, `docs/architecture/evolution.md` §2 rule 1),
 *   with `devices`: a device the hub recorded in the last N days (30 by
 *   default) on a published build writes a tag or revision the new registry
 *   cannot read. A recorded fingerprint no published build has is ignored,
 *   so a modified client cannot block deploys.
 *
 * {@link check} is the plain function (a CLI or a test calls it with no
 * Alchemy); {@link gate} is the stack's Resource. A Resource, not an Action:
 * the evolution check reads back the registry the last deploy recorded, which
 * only a resource's state holds. Its props are the registry fingerprint and
 * description, the lock's hash and what the lock and lint found, so a deploy
 * with nothing changed plans nothing.
 *
 * @module
 */
import { Data, Effect, Layer } from "effect"
import { DomainLint, DomainMap, Registry } from "causalog"
import { Lock } from "@causalog/testing/laws"

import { Provider, Resource } from "./internal/alchemy.js"

import type { Model } from "causalog"

/** A device's registry as the hub recorded it: what `recentRegistries` of `@causalog/sync/hub` lists. */
export interface SeenDeviceRegistry {
	readonly fingerprint: string
	readonly revisions: Readonly<Record<string, number>>
}

/** How long a device counts as recently seen by {@link GateOptions}' `devices` check by default: 30 days. */
export const RECENTLY_SEEN_DAYS = 30

/** What {@link gate} and {@link check} take beside the model. */
export interface GateOptions {
	/**
	 * The registry skew check (EV02): the hub registry must read every tag and
	 * revision of every device the hub recorded in the last `days` days on a
	 * published build. No skew check without it.
	 */
	readonly devices?: {
		/**
		 * The registries the hub recorded for devices seen since `since` (epoch
		 * milliseconds): the hub's `recentRegistries`, run against its store.
		 * A failure fails the gate.
		 */
		readonly seen: (since: number) => Effect.Effect<ReadonlyArray<SeenDeviceRegistry>, unknown>
		/**
		 * The fingerprints of the published registry builds (each deploy's
		 * manifest `registry.fingerprint`); a device on any other is ignored.
		 */
		readonly published: ReadonlyArray<string>
		/** How many days back a device counts as recently seen; {@link RECENTLY_SEEN_DAYS} by default. */
		readonly days?: number
	}
	/** The model's rule lock file (V09, `Verify.model`'s `lock`); no lock check without it. */
	readonly lock?: string
	/** The domain lint (R02); no lint without it. */
	readonly domains?: {
		/** The baseline file (`DomainLint.baselineOf`). */
		readonly baseline: string
		readonly rules?: ReadonlyArray<DomainLint.DomainRule>
		readonly map?: DomainMap.DomainMapOptions
	}
}

/** The props of a {@link GateResource}: what the checks found, as data. */
export interface GateProps {
	readonly model: string
	readonly registry: {
		readonly fingerprint: string
		readonly description: Registry.RegistryDescription
	}
	/** The lock file and the hash of what it holds (`Lock.hash`), when a lock is given and readable. */
	readonly lock: { readonly path: string; readonly hash: string | null } | null
	/** The domain baseline file, when the lint runs. */
	readonly baseline: string | null
	/** What fails the gate from the lock and the lint, one message each; empty when they pass. */
	readonly findings: ReadonlyArray<string>
}

/** What a {@link GateResource} reports once passed: the inputs it passed with. */
export interface GateAttributes {
	readonly model: string
	readonly fingerprint: string
	readonly lockHash: string | null
}

export type GateResource = Resource<"GraphEventStore.Gate", GateProps, GateAttributes>

export const GateResource = Resource<GateResource>("GraphEventStore.Gate")

/** The gate refused a deploy: every finding, one per line. */
export class GateFailed extends Data.TaggedError("GateFailed")<{
	readonly model: string
	readonly findings: ReadonlyArray<string>
}> {
	get message() {
		return `The deploy gate of ${this.model} failed:\n${this.findings.map((f) => `- ${f}`).join("\n")}`
	}
}

const readText = (path: string): Effect.Effect<string | undefined, unknown> =>
	Effect.tryPromise(async () => {
		const fs = await import("node:fs/promises")
		return fs.readFile(path, "utf8").catch((error: unknown) => {
			if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined
			throw error
		})
	})

const lockCheck = (model: Model.Model, path: string) =>
	Effect.gen(function* () {
		const text = yield* readText(path)
		if (text === undefined)
			return { hash: null, findings: [`rule lock: no lock file at ${path}; write it with ${Lock.UPDATE_ENV}=1 outside CI`] }
		const locked = yield* Effect.try(() => Lock.parse(text))
		const comparison = Lock.compare(locked, yield* Lock.of(model))
		return {
			hash: yield* Lock.hash(locked),
			findings: comparison.failures.map((f) => `rule lock: ${f.rule}: ${f.detail}`),
		}
	}).pipe(Effect.catch((error) => Effect.succeed({ hash: null, findings: [`rule lock: ${path} is not a lock file: ${String(error)}`] })))

const lintCheck = (model: Model.Model, domains: NonNullable<GateOptions["domains"]>) =>
	Effect.gen(function* () {
		const text = yield* readText(domains.baseline)
		if (text === undefined) return [`domain lint: no baseline file at ${domains.baseline}`]
		const map = DomainMap.domainMap(model.registry, domains.map)
		return DomainLint.checkDomainMap(map, text, domains.rules).map((f) => `domain lint: ${f.message}`)
	}).pipe(Effect.catch((error) => Effect.succeed([`domain lint: cannot read ${domains.baseline}: ${String(error)}`])))

/**
 * What strands a device: of the registries recorded recently on a published
 * build, each tag the new registry lacks or reads only at a lower revision.
 */
export const skewFindings = (
	description: Registry.RegistryDescription,
	seen: ReadonlyArray<SeenDeviceRegistry>,
	published: ReadonlyArray<string>
): ReadonlyArray<string> => {
	const listed = new Set(published)
	const byFingerprint = new Map(seen.filter((r) => listed.has(r.fingerprint)).map((r) => [r.fingerprint, r]))
	return [...byFingerprint.values()].flatMap((device) =>
		Object.entries(device.revisions).flatMap(([tag, revision]) => {
			const held = description[tag]
			return held === undefined
				? [`registry skew: a recently seen device on ${device.fingerprint} writes ${tag}, which this registry does not have`]
				: held.revision < revision
					? [
							`registry skew: a recently seen device on ${device.fingerprint} writes ${tag} at revision ${revision}; this registry reads up to ${held.revision}`,
						]
					: []
		})
	)
}

const devicesCheck = (model: Model.Model, devices: NonNullable<GateOptions["devices"]>) =>
	Effect.suspend(() => devices.seen(Date.now() - (devices.days ?? RECENTLY_SEEN_DAYS) * 24 * 60 * 60 * 1000)).pipe(
		Effect.map((seen) => skewFindings(Registry.describe(model.registry), seen, devices.published)),
		Effect.catch((error) =>
			Effect.succeed([`registry skew: cannot read the devices the hub recorded: ${String(error)}`])
		)
	)

/**
 * The gate's inputs, checked: the registry's fingerprint and description, the
 * lock's hash, and what the lock, the lint and the skew check found. No Alchemy; the files
 * are read with `node:fs`.
 */
export const check = (model: Model.Model, options: GateOptions = {}): Effect.Effect<GateProps> =>
	Effect.gen(function* () {
		const lock = options.lock === undefined ? undefined : yield* lockCheck(model, options.lock)
		const lint = options.domains === undefined ? [] : yield* lintCheck(model, options.domains)
		const skew = options.devices === undefined ? [] : yield* devicesCheck(model, options.devices)
		return {
			model: model.name,
			registry: {
				fingerprint: Registry.fingerprint(model.registry),
				description: Registry.describe(model.registry),
			},
			lock: options.lock === undefined ? null : { path: options.lock, hash: lock!.hash },
			baseline: options.domains?.baseline ?? null,
			findings: [...(lock?.findings ?? []), ...lint, ...skew],
		}
	})

/** What fails a deploy from `olds` (deployed, if any) to `news`: the findings, then the registry's evolution. */
export const failures = (olds: GateProps | undefined, news: GateProps): ReadonlyArray<string> => [
	...news.findings,
	...(olds === undefined
		? []
		: Registry.evolution(olds.registry.description, news.registry.description).map(
				(i) => `registry evolution: ${i.message}`
			)),
]

/**
 * The model's gate in a stack. Pass it to `StoreSchema` (`gate`) so the
 * schema is applied only once it passed:
 *
 *     const gate = yield* Graph.gate(Company, { lock: "./Company.lock.json",
 *                                               domains: { baseline: "./Company.domains.txt" } })
 */
export const gate = (model: Model.Model, options: GateOptions = {}) => GateResource(`${model.name}Gate`, check(model, options))

const refuse = (olds: GateProps | undefined, news: GateProps) => {
	const found = failures(olds, news)
	return found.length === 0 ? Effect.void : Effect.fail(new GateFailed({ model: news.model, findings: found }))
}

/** `Graph.gate`'s provider: the same in `alchemy deploy` and `alchemy dev` (it touches nothing remote). */
export const GateProvider = (): Layer.Layer<Provider.Provider<GateResource>> =>
	Provider.succeed(GateResource, {
		// Plan time: a failing gate fails the plan, before anything is applied.
		diff: ({ olds, news }) => refuse(olds, news as GateProps),
		// A first deploy has no diff: check here too (no previous registry to evolve from).
		reconcile: ({ olds, news }) =>
			refuse(olds, news).pipe(
				Effect.as({ model: news.model, fingerprint: news.registry.fingerprint, lockHash: news.lock?.hash ?? null })
			),
		delete: () => Effect.void,
	}) as Layer.Layer<Provider.Provider<GateResource>>
