/**
 * The deploy gate (`Deployment.check`, `Deployment.gate`): what must hold
 * before a model is deployed, with no deploy tool. It reports, as tagged
 * findings:
 *
 * - **`RuleLockBroken`**, with `lock`: a locked rule deleted, weakened or
 *   downgraded (`Deployment.Lock.compare` of the lock file against the model);
 * - **`DomainLintUnaccepted`**, with `domains`: a cross-domain link, cycle or
 *   rule finding the baseline file does not accept (`DomainLint.checkDomainMap`);
 * - **`RegistryIncompatible`**, with `previous`: the registry cannot read what
 *   the previous deploy's registry wrote (`Registry.incompatibilities` against the
 *   manifest's `registry.description`): a tag removed, a revision lowered, a
 *   backlink key or target removed;
 * - **`DevicesStranded`**, with `devices`: a device the hub recorded within the
 *   window (30 days by default) on a published build writes a tag, or a
 *   revision of one, this registry cannot read
 *   (`docs/architecture/evolution.md` §2 rule 1). A recorded fingerprint no
 *   published build has is ignored, so a modified client cannot block deploys.
 *
 * The lock and the baseline are read by path through Effect's `FileSystem`
 * (`NodeFileSystem.layer` on Node). A file that is absent or does not parse is
 * an error, `LockUnreadable` or `BaselineUnreadable`, never a finding: the gate
 * cannot pass on what it could not read.
 *
 *     const findings = yield* Deployment.check(Company, { lock: "./Company.lock.json", previous })
 *     yield* Deployment.gate(Company, { lock: "./Company.lock.json", previous }) // fails with DeployRefused
 *
 * @module
 */
import { Data, DateTime, Effect, FileSystem } from "effect"

import { checkDomainMap } from "./DomainLint.js"
import { domainMap } from "./DomainMap.js"
import * as Lock from "./DeploymentLock.js"
import { describe as describeRegistry, incompatibilities } from "./Registry.js"

import type { Duration } from "effect"
import type { DomainFinding, DomainRule } from "./DomainLint.js"
import type { DomainMapOptions } from "./DomainMap.js"
import type { Model } from "./Model.js"
import type { Incompatibility, RegistryDescription } from "./Registry.js"

// ============================================================================
// Findings
// ============================================================================

/**
 * A locked rule deleted, weakened or downgraded: one of `Deployment.Lock.compare`'s failures.
 *
 * @since 0.1.0
 * @public
 */
export interface RuleLockBroken {
	readonly _tag: "RuleLockBroken"
	readonly rule: string
	readonly problem: Lock.Problem
	readonly detail: string
	/** {@link describeFinding}'s line. */
	readonly message: string
}

/**
 * The registry cannot read what the previous deploy's registry wrote.
 *
 * @since 0.1.0
 * @public
 */
export interface RegistryIncompatible {
	readonly _tag: "RegistryIncompatible"
	readonly incompatibility: Incompatibility
	/** {@link describeFinding}'s line, which holds the incompatibility's own message. */
	readonly message: string
}

/**
 * A domain-lint finding the baseline does not accept.
 *
 * @since 0.1.0
 * @public
 */
export interface DomainLintUnaccepted {
	readonly _tag: "DomainLintUnaccepted"
	readonly finding: DomainFinding
	/** {@link describeFinding}'s line. */
	readonly message: string
}

/**
 * A device seen within the window, on a published build, writes `tag` at
 * `revision`, and this registry reads `tag` only up to `reads` (`null`: it has
 * no such tag).
 *
 * @since 0.1.0
 * @public
 */
export interface DevicesStranded {
	readonly _tag: "DevicesStranded"
	readonly fingerprint: string
	readonly tag: string
	readonly revision: number
	readonly reads: number | null
	/** {@link describeFinding}'s line. */
	readonly message: string
}

/**
 * What fails the gate: each finding says what it is in `message`, as `Registry.Finding` does.
 *
 * @since 0.1.0
 * @public
 */
export type Finding = RuleLockBroken | RegistryIncompatible | DomainLintUnaccepted | DevicesStranded

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/**
 * One line of prose for a finding: its `message`, from its other fields.
 *
 * **Example** (Describing a stranded device)
 *
 * ```ts
 * import { Deployment } from "causalog"
 *
 * const line = Deployment.describeFinding({
 *   _tag: "DevicesStranded", fingerprint: "bciq4f", tag: "BookLoaned", revision: 2, reads: 1
 * })
 * console.log(line)
 * // registry skew: a recently seen device on bciq4f writes BookLoaned at revision 2; this registry reads up to 1
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const describeFinding = (finding: DistributiveOmit<Finding, "message">): string => {
	switch (finding._tag) {
		case "RuleLockBroken":
			return `rule lock: ${finding.rule}: ${finding.detail}`
		case "RegistryIncompatible":
			return `registry evolution: ${finding.incompatibility.message}`
		case "DomainLintUnaccepted":
			return `domain lint: ${finding.finding.message}`
		case "DevicesStranded":
			return finding.reads === null
				? `registry skew: a recently seen device on ${finding.fingerprint} writes ${finding.tag}, which this registry does not have`
				: `registry skew: a recently seen device on ${finding.fingerprint} writes ${finding.tag} at revision ${finding.revision}; this registry reads up to ${finding.reads}`
	}
}

/** The finding, with {@link describeFinding}'s line as its message. */
const withMessage = <F extends DistributiveOmit<Finding, "message">>(finding: F): F & { readonly message: string } => ({
	...finding,
	message: describeFinding(finding),
})

// ============================================================================
// Errors
// ============================================================================

/**
 * The rule lock file at `path` is absent or is not a lock file: the gate cannot check the rules.
 *
 * @since 0.1.0
 * @public
 */
export class LockUnreadable extends Data.TaggedError("LockUnreadable")<{
	readonly path: string
	readonly reason: string
}> {
	override get message() {
		return `The rule lock ${this.path} cannot be read: ${this.reason}. Write it with Deployment.Lock.render(yield* Deployment.Lock.of(model)), or with Verify.model's lock and UPDATE_VERIFY_LOCK=1 outside CI.`
	}
}

/**
 * The domain baseline file at `path` is absent or cannot be read: the gate cannot run the domain lint.
 *
 * @since 0.1.0
 * @public
 */
export class BaselineUnreadable extends Data.TaggedError("BaselineUnreadable")<{
	readonly path: string
	readonly reason: string
}> {
	override get message() {
		return `The domain baseline ${this.path} cannot be read: ${this.reason}. Write it with DomainLint.baselineOf(DomainMap.domainMap(registry)).`
	}
}

/**
 * The gate refused a deploy of `model`: every finding, as {@link check} reported it.
 *
 * @since 0.1.0
 * @public
 */
export class DeployRefused extends Data.TaggedError("DeployRefused")<{
	readonly model: string
	readonly findings: ReadonlyArray<Finding>
}> {
	override get message() {
		return `The deploy gate of ${this.model} failed:\n${this.findings.map((f) => `- ${f.message}`).join("\n")}`
	}
}

// ============================================================================
// The checks
// ============================================================================

/**
 * A device's registry as the hub recorded it: what `Sync.recentRegistries` of `@causalog/sync/hub` lists.
 *
 * @since 0.1.0
 * @public
 */
export interface SeenDeviceRegistry {
	readonly fingerprint: string
	/** The payload revision it writes of each tag. */
	readonly revisions: Readonly<Record<string, number>>
}

/** How long ago a device counts as recently seen by default. */
const RECENTLY_SEEN: Duration.Input = "30 days"

/**
 * What {@link check} and {@link gate} take beside the model; each check runs only when its key is given.
 *
 * @since 0.1.0
 * @public
 */
export interface CheckOptions<E = never, R = never> {
	/** The model's rule lock file (`Deployment.Lock.render` of `Deployment.Lock.of`). */
	readonly lock?: string
	/** The manifest of the deploy before this one, whose registry this one must read. */
	readonly previous?: { readonly registry: { readonly description: RegistryDescription } }
	/** The domain lint. */
	readonly domains?: {
		/** The baseline file (`DomainLint.baselineOf`). */
		readonly baseline: string
		readonly rules?: ReadonlyArray<DomainRule>
		readonly map?: DomainMapOptions
	}
	/** The registry skew check: this registry must read what every recently seen device writes. */
	readonly devices?: {
		/**
		 * The registries the hub recorded for devices seen since `since`: the
		 * hub's `Sync.recentRegistries({ since })`, run against its store. Its
		 * failure is the check's.
		 */
		readonly recorded: (since: DateTime.Utc) => Effect.Effect<ReadonlyArray<SeenDeviceRegistry>, E, R>
		/** The fingerprints of the published builds (each deploy's manifest `registry.fingerprint`); a device on any other is ignored. */
		readonly published: ReadonlyArray<string>
		/** How long ago a device counts as recently seen; 30 days by default. */
		readonly seen?: { readonly within: Duration.Input }
	}
}

const reasonOf = (error: unknown): string =>
	(error as { readonly _tag?: unknown } | null)?._tag === "PlatformError" || error instanceof Error
		? (error as Error).message
		: String(error)

const readText = <X>(path: string, unreadable: (reason: string) => X): Effect.Effect<string, X, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		return yield* Effect.mapError(fs.readFileString(path), (error) => unreadable(reasonOf(error)))
	})

const lockFindings = (model: Model, path: string) =>
	Effect.gen(function* () {
		const unreadable = (reason: string) => new LockUnreadable({ path, reason })
		const text = yield* readText(path, unreadable)
		const locked = yield* Effect.try({ try: () => Lock.parse(text), catch: (error) => unreadable(reasonOf(error)) })
		const { failures } = Lock.compare(locked, yield* Lock.of(model))
		return failures.map(
			(f): RuleLockBroken => withMessage({ _tag: "RuleLockBroken", rule: f.rule, problem: f.problem, detail: f.detail })
		)
	})

const lintFindings = (model: Model, domains: NonNullable<CheckOptions["domains"]>) =>
	Effect.map(
		readText(domains.baseline, (reason) => new BaselineUnreadable({ path: domains.baseline, reason })),
		(text) =>
			checkDomainMap(domainMap(model.events, domains.map), text, domains.rules).map(
				(finding): DomainLintUnaccepted => withMessage({ _tag: "DomainLintUnaccepted", finding })
			)
	)

/** What strands a device: of the registries recorded on a published build, each tag `description` lacks or reads only at a lower revision. */
const skewOf = (
	description: RegistryDescription,
	recorded: ReadonlyArray<SeenDeviceRegistry>,
	published: ReadonlyArray<string>
): ReadonlyArray<DevicesStranded> => {
	const listed = new Set(published)
	const byFingerprint = new Map(recorded.filter((r) => listed.has(r.fingerprint)).map((r) => [r.fingerprint, r]))
	return [...byFingerprint.values()].flatMap((device) =>
		Object.entries(device.revisions).flatMap(([tag, revision]): ReadonlyArray<DevicesStranded> => {
			const held = description[tag]
			return held === undefined || held.revision < revision
				? [withMessage({ _tag: "DevicesStranded", fingerprint: device.fingerprint, tag, revision, reads: held?.revision ?? null })]
				: []
		})
	)
}

const skewFindings = <E, R>(model: Model, devices: NonNullable<CheckOptions<E, R>["devices"]>) =>
	Effect.gen(function* () {
		const since = DateTime.subtractDuration(yield* DateTime.now, devices.seen?.within ?? RECENTLY_SEEN)
		const recorded = yield* devices.recorded(since)
		return skewOf(describeRegistry(model.events), recorded, devices.published)
	})

/**
 * Each way the registry described by `next` (wanted) cannot read what `previous` (deployed) wrote (`Registry.incompatibilities`), as a finding.
 *
 * **Example** (Finding what the new registry cannot read)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Deployment, Registry } from "causalog"
 * import { library } from "./library.js"
 *
 * // The deploy before this one also stored `BookWithdrawn`, which this registry no longer has.
 * const withdrawals = Registry.define({ Catalog: { BookWithdrawn: { payload: { isbn: S.String }, oneFactPer: ["isbn"] } } })
 * const previous = { registry: { description: { ...Registry.describe(library), ...Registry.describe(withdrawals) } } }
 *
 * const findings = Deployment.evolutionOf(previous.registry.description, Registry.describe(library))
 * console.log(findings.map((finding) => finding.incompatibility._tag)) // [ 'TagRemoved' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const evolutionOf = (previous: RegistryDescription, next: RegistryDescription): ReadonlyArray<RegistryIncompatible> =>
	incompatibilities(previous, next).map(
		(incompatibility): RegistryIncompatible => withMessage({ _tag: "RegistryIncompatible", incompatibility })
	)

/**
 * What fails a deploy of `model`: the lock's findings, then the domain lint's,
 * the registry's evolution from `previous`, and the registry skew, each only
 * when its option is given. Empty when the deploy may go ahead. Fails with
 * {@link LockUnreadable} or {@link BaselineUnreadable} when a file cannot be
 * read, and with what `devices.recorded` fails with.
 *
 * **Example** (Checking a deploy against the previous one)
 *
 * ```ts
 * import { Effect, FileSystem, Schema as S } from "effect"
 * import { Deployment, Registry } from "causalog"
 * import { Library, library } from "./library.js"
 *
 * // The deploy before this one also stored `BookWithdrawn`, which this registry no longer has.
 * const withdrawals = Registry.define({ Catalog: { BookWithdrawn: { payload: { isbn: S.String }, oneFactPer: ["isbn"] } } })
 * const previous = { registry: { description: { ...Registry.describe(library), ...Registry.describe(withdrawals) } } }
 *
 * // The lock and the baseline are read through `FileSystem` (`NodeFileSystem.layer` on Node); this check reads no file.
 * const findings = Deployment.check(Library, { previous }).pipe(Effect.provide(FileSystem.layerNoop({})))
 * Effect.runPromise(findings).then((found) => console.log(found.map((finding) => finding._tag))) // [ 'RegistryIncompatible' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const check = <E = never, R = never>(
	model: Model,
	options: CheckOptions<E, R> = {}
): Effect.Effect<ReadonlyArray<Finding>, LockUnreadable | BaselineUnreadable | E, FileSystem.FileSystem | R> =>
	Effect.gen(function* () {
		const lock = options.lock === undefined ? [] : yield* lockFindings(model, options.lock)
		const lint = options.domains === undefined ? [] : yield* lintFindings(model, options.domains)
		const evolved = options.previous === undefined ? [] : evolutionOf(options.previous.registry.description, describeRegistry(model.events))
		const skew = options.devices === undefined ? [] : yield* skewFindings(model, options.devices)
		return [...lock, ...lint, ...evolved, ...skew]
	})

/**
 * {@link check}, failing with {@link DeployRefused} when it finds anything: run
 * it before the schema is applied.
 *
 * **Example** (Refusing a deploy that would strand stored events)
 *
 * ```ts
 * import { Effect, FileSystem, Schema as S } from "effect"
 * import { Deployment, Registry } from "causalog"
 * import { Library, library } from "./library.js"
 *
 * // The deploy before this one also stored `BookWithdrawn`, which this registry no longer has.
 * const withdrawals = Registry.define({ Catalog: { BookWithdrawn: { payload: { isbn: S.String }, oneFactPer: ["isbn"] } } })
 * const previous = { registry: { description: { ...Registry.describe(library), ...Registry.describe(withdrawals) } } }
 *
 * const deploy = Deployment.gate(Library, { previous }).pipe(
 *   Effect.catchTag("DeployRefused", (refused) => Effect.succeed(refused.findings.length)),
 *   Effect.provide(FileSystem.layerNoop({}))
 * )
 * Effect.runPromise(deploy).then(console.log) // 1
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const gate = <E = never, R = never>(
	model: Model,
	options: CheckOptions<E, R> = {}
): Effect.Effect<void, DeployRefused | LockUnreadable | BaselineUnreadable | E, FileSystem.FileSystem | R> =>
	Effect.flatMap(check(model, options), (findings) =>
		findings.length === 0 ? Effect.void : Effect.fail(new DeployRefused({ model: model.name, findings }))
	)
