/**
 * `Causalog.Gate`: the pre-deploy checks in a stack, owned by the deploy
 * (`docs/architecture/alchemy-integration.md` §3.2). The checks are the
 * core's `Deployment.check` (DR-09: the function first, the resource a thin
 * wrapper), and the gate fails the plan, before anything is applied, with the
 * core's `Deployment.DeployRefused` and its tagged findings:
 *
 * - **`RuleLockBroken`**: a locked rule deleted, weakened or downgraded
 *   (`lock`);
 * - **`DomainLintUnaccepted`**: a cross-domain link, cycle or rule finding the
 *   baseline file does not accept (`domains`);
 * - **`RegistryIncompatible`**: a registry that cannot read what the deployed
 *   one wrote, against the registry description the last deploy recorded;
 * - **`DevicesStranded`**, with `devices`: a device the hub recorded within the
 *   window (30 days by default) on a published build writes a tag or revision
 *   the new registry cannot read.
 *
 * A Resource, not an Action: the evolution check reads back the registry the
 * last deploy recorded, which only a resource's state holds. Its props are the
 * deployment manifest's registry part (fingerprint and description), the
 * lock's hash and what the lock, the lint and the skew check found, so a
 * deploy with nothing changed plans nothing.
 *
 * The lock and the baseline are read through the stack's `FileSystem`, or with
 * `node:fs` when the stack has none.
 *
 * @module
 */
import { Deployment, Registry } from "causalog"
import { Effect, FileSystem, Layer, Option, PlatformError } from "effect"

import { Provider, Resource } from "./internal/alchemy.js"

import type { Model } from "causalog"

/**
 * What {@link Gate} takes beside its id: the model, and `Deployment.check`'s options; the previous registry is the stack's.
 *
 * @since 0.1.0
 * @experimental
 */
export interface GateOptions<E = never, R = never> extends Omit<Deployment.CheckOptions<E, R>, "previous"> {
	/** The model whose deploy the gate checks. */
	readonly model: Model.Model
}

/**
 * The props of a {@link Gate}: what the checks found, as data.
 *
 * @since 0.1.0
 * @experimental
 */
export interface GateProps {
	readonly model: string
	/** The deployment manifest's registry part: its fingerprint and description. */
	readonly registry: Deployment.RegistryManifest
	/** The lock file and the hash of what it holds (`Deployment.Lock.hash`), when a lock is given. */
	readonly lock: { readonly path: string; readonly hash: string | null } | null
	/** The domain baseline file, when the lint runs. */
	readonly baseline: string | null
	/** What fails the gate from the lock, the lint and the skew check; empty when they pass. */
	readonly findings: ReadonlyArray<Deployment.Finding>
}

/**
 * What a {@link Gate} reports once passed: the inputs it passed with.
 *
 * @since 0.1.0
 * @experimental
 */
export interface GateAttributes {
	readonly model: string
	readonly fingerprint: string
	readonly lockHash: string | null
}

/**
 * The gate resource, as a stack holds it (its type, `Causalog.Gate`, is recorded in the stack's state).
 *
 * @since 0.1.0
 * @experimental
 */
export type Gate = Resource<"Causalog.Gate", GateProps, GateAttributes>

/** The resource itself; {@link Gate} builds its props from a model. */
const GateResource = Resource<Gate>("Causalog.Gate")

/** A file system that reads with `node:fs`, for a stack that provides none. */
const nodeFiles = FileSystem.layerNoop({
	readFileString: (path) =>
		Effect.tryPromise({
			try: async () => (await import("node:fs/promises")).readFile(path, "utf8"),
			catch: (cause) =>
				PlatformError.systemError({
					_tag: (cause as { readonly code?: unknown } | null)?.code === "ENOENT" ? "NotFound" : "Unknown",
					module: "FileSystem",
					method: "readFileString",
					pathOrDescriptor: path,
					description: cause instanceof Error ? cause.message : String(cause),
				}),
		}),
})

/** `effect` with the stack's `FileSystem`, or {@link nodeFiles}. */
const withFiles = <A, E, R>(effect: Effect.Effect<A, E, R | FileSystem.FileSystem>): Effect.Effect<A, E, Exclude<R, FileSystem.FileSystem>> =>
	Effect.flatMap(Effect.serviceOption(FileSystem.FileSystem), (found) =>
		Option.isSome(found)
			? Effect.provideService(effect, FileSystem.FileSystem, found.value)
			: Effect.provide(effect, nodeFiles)
	) as Effect.Effect<A, E, Exclude<R, FileSystem.FileSystem>>

/** The hash of the lock file at `path`, as `Deployment.check` read it. */
const lockHash = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const text = yield* Effect.orDie(fs.readFileString(path))
		return yield* Deployment.Lock.hash(Deployment.Lock.parse(text))
	})

/**
 * The gate's props: `Deployment.check`'s findings, with the registry and the lock's hash. A file that cannot be
 * read, or a failing `devices.recorded`, fails the deploy as a defect: props are computed with no typed error.
 */
const propsOf = <E, R>({ model, ...options }: GateOptions<E, R>) =>
	withFiles(
		Effect.gen(function* () {
			const findings = yield* Deployment.check(model, options)
			return {
				model: model.name,
				registry: { fingerprint: Registry.fingerprint(model.events), description: Registry.describe(model.events) },
				lock: options.lock === undefined ? null : { path: options.lock, hash: yield* lockHash(options.lock) },
				baseline: options.domains?.baseline ?? null,
				findings,
			} satisfies GateProps
		}).pipe(Effect.orDie)
	)

/**
 * A model's gate in a stack, under the logical id `id`. Pass it to `StoreSchema` (`gate`) so the
 * schema is applied only once it passed.
 *
 * The id is the gate's name in the stack's state, and the registry evolution is checked against the registry the
 * last deploy recorded under the same id: keep it from one deploy to the next. A stack that deployed the gate of
 * an earlier release recorded it as `${model.name}Gate` (`"CompanyGate"` for a model named `Company`).
 *
 * A lock or baseline that cannot be read fails the deploy with the core's
 * `Deployment.LockUnreadable` or `Deployment.BaselineUnreadable` as its defect,
 * and so does a failure of `devices.recorded`.
 *
 * **Example** (Checking the model before a deploy applies anything)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as Causalog from "@causalog/alchemy"
 * import { Library } from "./library.js"
 *
 * // The stack's body: `Alchemy.Stack("Library", { providers: Causalog.providers(), state }, resources)`.
 * export const resources = Effect.gen(function* () {
 *   // The plan fails with `Deployment.DeployRefused` when a locked rule was weakened, the domain lint finds what the
 *   // baseline does not accept, or the registry cannot read what the last deploy under "LibraryGate" wrote.
 *   const gate = yield* Causalog.Gate("LibraryGate", {
 *     model: Library,
 *     lock: "./Library.lock.json",
 *     domains: { baseline: "./Library.domains.txt" },
 *   })
 *   return { fingerprint: gate.fingerprint }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const Gate = <E = never, R = never>(id: string, options: GateOptions<E, R>) => GateResource(id, propsOf(options))

/** What fails a deploy from `olds` (deployed, if any) to `news`: the findings, then the registry's evolution. */
const refuse = (olds: GateProps | undefined, news: GateProps) => {
	const found = [
		...news.findings,
		...(olds === undefined ? [] : Deployment.evolutionOf(olds.registry.description, news.registry.description)),
	]
	return found.length === 0 ? Effect.void : Effect.fail(new Deployment.DeployRefused({ model: news.model, findings: found }))
}

/**
 * `Causalog.Gate`'s provider: the same in `alchemy deploy` and `alchemy dev` (it touches nothing remote).
 *
 * **Example** (A stack that only checks its model)
 *
 * ```ts
 * import * as Causalog from "@causalog/alchemy"
 * import { Library } from "./library.js"
 *
 * // Its provider, alone, when the stack holds a gate and no store schema (`Causalog.providers()` has both).
 * export const providers = Causalog.GateProvider()
 *
 * // The stack's body: the gate's registry evolution is checked against the last deploy's.
 * export const resources = Causalog.Gate("LibraryGate", { model: Library })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const GateProvider = (): Layer.Layer<Provider.Provider<Gate>> =>
	Provider.succeed(GateResource, {
		// Plan time: a failing gate fails the plan, before anything is applied.
		diff: ({ olds, news }) => refuse(olds, news as GateProps),
		// A first deploy has no diff: check here too (no previous registry to evolve from).
		reconcile: ({ olds, news }) =>
			refuse(olds, news).pipe(
				Effect.as({ model: news.model, fingerprint: news.registry.fingerprint, lockHash: news.lock?.hash ?? null })
			),
		delete: () => Effect.void,
	}) as Layer.Layer<Provider.Provider<Gate>>
