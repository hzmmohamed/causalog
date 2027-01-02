/**
 * The deploy commands of the `causalog` tool, for a Postgres deploy without Alchemy:
 *
 *     causalog migrate <module>     the deploy gate, then the store's layout, then the manifest kept
 *     causalog backfill <module>    the module's declared projectors and warm queries, filled to the head
 *     causalog manifest <module>    the manifest of this build, printed (no database)
 *
 * Each imports the model module by path, as `inspect` does: a module exporting one `Model` and, beside it, `deploy`,
 * what the commands read of the deploy (`{ store, projectors, warm: { schema } }`, each optional). The Postgres
 * packages are the project's, optional peers of `@causalog/api`, imported only here.
 *
 * @internal
 */
import { Cause, Console, Duration, Effect, FileSystem, HashMap, Layer, Logger, Option, Redacted, References, Schema as S } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Deployment, type Model } from "causalog"

import type * as Postgres from "@causalog/postgres"
import type * as ProjectionHosting from "@causalog/projection-hosting"
import type * as ProjectionPostgres from "@causalog/projection-postgres"
import type * as SqlPg from "@effect/sql-pg"

import { fail, Failure, messageOf } from "./Failure.js"

/** What the deploy commands reach outside themselves. */
export interface DeployOptions {
	readonly env?: Readonly<Record<string, string | undefined>>
	readonly importPackage?: (name: string) => Promise<unknown>
}

/** A model module as the deploy commands read it: its model, and its `deploy` export (undefined without one). */
export interface DeployModule {
	readonly model: Model.Model
	readonly deploy: unknown
}

/** The packages each command imports, by name, with what to install. */
interface Packages {
	readonly "@causalog/postgres": typeof Postgres
	readonly "@effect/sql-pg": typeof SqlPg
	readonly "@causalog/projection-hosting": typeof ProjectionHosting
	readonly "@causalog/projection-postgres": typeof ProjectionPostgres
}

/** The unit a declared projector or a warm query is stepped as: its `catchUp`. */
type Unit = Parameters<typeof ProjectionHosting.Backfill.run>[0][number]

/** The `deploy` export, read. */
interface Settings {
	readonly store: Postgres.PostgresStoreOptions | undefined
	readonly projectors: ReadonlyArray<Unit>
	readonly warm: { readonly schema: string } | undefined
}

const settingKeys = new Set(["store", "projectors", "warm"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

/** The module's `deploy` export, checked: each key is one the commands read, each value of its shape. */
const settingsOf = (file: string, deploy: unknown): Effect.Effect<Settings, Failure> =>
	Effect.gen(function* () {
		if (deploy === undefined) return { store: undefined, projectors: [], warm: undefined }
		const where = `${file}: its \`deploy\` export`
		if (!isRecord(deploy)) return yield* fail(`${where} is not an object: export { store, projectors, warm }.`)
		const unknown = Object.keys(deploy).filter((key) => !settingKeys.has(key))
		if (unknown.length > 0)
			return yield* fail(`${where} has ${unknown.length === 1 ? "a key" : "keys"} the deploy commands do not read: ${unknown.join(", ")}.`)
		const { store, projectors, warm } = deploy
		if (store !== undefined && !isRecord(store)) return yield* fail(`${where}: \`store\` is not the store's options (an object).`)
		if (projectors !== undefined) {
			const built =
				Array.isArray(projectors) &&
				projectors.every((p) => isRecord(p) && isRecord(p["catchUp"]) && typeof p["catchUp"]["id"] === "string")
			if (!built) return yield* fail(`${where}: \`projectors\` is not a list of declared projectors (\`Projector…build()\`).`)
		}
		if (warm !== undefined && !(isRecord(warm) && typeof warm["schema"] === "string" && warm["schema"] !== ""))
			return yield* fail(`${where}: \`warm\` is not { schema }, the schema of the warm queries' tables.`)
		const unknownWarm = warm === undefined ? [] : Object.keys(warm).filter((key) => key !== "schema")
		if (unknownWarm.length > 0)
			return yield* fail(
				`${where}: \`warm\` has ${unknownWarm.length === 1 ? "a key" : "keys"} the deploy commands do not read: ${unknownWarm.map((key) => `warm.${key}`).join(", ")}.`
			)
		return {
			store: store as Postgres.PostgresStoreOptions | undefined,
			projectors: (projectors ?? []) as ReadonlyArray<Unit>,
			warm: warm as { readonly schema: string } | undefined,
		}
	})

/** Imports `name` through `options.importPackage`; a package that is not there is named, with the command. */
const load =
	(options: DeployOptions) =>
	<K extends keyof Packages>(command: string, name: K): Effect.Effect<Packages[K], Failure> =>
		Effect.tryPromise({
			try: () => (options.importPackage ?? ((name: string) => import(/* @vite-ignore */ name)))(name) as Promise<Packages[K]>,
			catch: (cause) =>
				new Failure({
					message: `causalog ${command} needs ${name} in your project (npm install ${name}): ${messageOf(cause)}`,
					exitCode: 1,
				}),
		})

/**
 * `text` with the connection string and its password taken out: no message of a deploy command prints either, even
 * one a driver or a defect wrote.
 */
const scrub = (text: string, url: string | undefined): string => {
	if (url === undefined || url === "") return text
	const secrets = new Set<string>([url])
	try {
		const parsed = new URL(url)
		if (parsed.password !== "") {
			secrets.add(parsed.password)
			secrets.add(decodeURIComponent(parsed.password))
		}
	} catch {
		// Not a URL: only the whole string is taken out.
	}
	let out = text
	for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("***")
	return out
}

/** `DATABASE_URL`, required. */
const databaseUrl = (env: Readonly<Record<string, string | undefined>>) =>
	Option.fromNullishOr(env["DATABASE_URL"]).pipe(Option.filter((url) => url !== ""))

/**
 * Runs a deploy command's `effect`: every failure it ends with, a defect included, becomes one message on standard
 * error with exit 1. The store's and the projectors' logs go to standard error too, from a warning up (below it the
 * command prints its own lines). Neither the message nor a log line holds the connection string or its password.
 */
const guarded = <A, E, R>(effect: Effect.Effect<A, E, R>, url: string | undefined): Effect.Effect<A, Failure, R> =>
	effect.pipe(
		Effect.provideService(References.MinimumLogLevel, "Warn"),
		Effect.provide(Logger.layer([Logger.withConsoleError(Logger.map(Logger.formatSimple, (line) => scrub(line, url)))])),
		Effect.catchCause((cause) => {
			const error = Cause.squash(cause)
			const message =
				error instanceof Failure
					? error.message
					: isRecord(error) && typeof error["_tag"] === "string" && error["_tag"] !== "CliFailure"
						? `${error["_tag"]}: ${messageOf(error)}`
						: messageOf(error)
			return Effect.fail(new Failure({ message: scrub(message, url), exitCode: 1 }))
		})
	)

// --- migrate ---

/** A manifest as its file's text. */
const ManifestJson = S.fromJsonString(Deployment.Manifest)

/** The manifest kept at `path`; undefined when the file is absent (a first deploy). */
const keptManifest = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* Effect.promise(() => import("node:fs/promises"))
		const text = yield* Effect.tryPromise({
			try: () => fs.readFile(path, "utf8"),
			catch: (cause) => cause,
		}).pipe(
			Effect.catch((cause) =>
				isRecord(cause) && cause["code"] === "ENOENT"
					? Effect.succeed(undefined)
					: fail(`migrate: cannot read the kept manifest ${path}: ${messageOf(cause)}`)
			)
		)
		if (text === undefined) return undefined
		let version: unknown
		try {
			version = (JSON.parse(text) as { readonly version?: unknown }).version
		} catch {
			version = undefined
		}
		if (version !== 2)
			return yield* fail(
				version === undefined
					? `migrate: ${path} is not a deployment manifest. Restore the last deploy's manifest there, or remove the file to deploy as a first deploy, with no registry check.`
					: `migrate: ${path} holds a version ${String(version)} manifest, and this build reads version 2, which records the registry's description. Remove the file to deploy as a first deploy, with no registry check; this deploy then writes a version 2 manifest there.`
			)
		return yield* S.decodeUnknownEffect(ManifestJson)(text).pipe(
			Effect.mapError(
				(error) => new Failure({ message: `migrate: ${path} is not a version 2 deployment manifest: ${error.message}`, exitCode: 1 })
			)
		)
	})

/**
 * Writes `manifest` at `path` once the layout is applied, its directory made if missing: to a file beside it, then
 * renamed into place, so the kept file is the last deploy's or this one's, never a cut-off one.
 */
const keepManifest = (path: string, manifest: Deployment.Manifest) =>
	Effect.gen(function* () {
		const text = `${yield* S.encodeEffect(ManifestJson)(manifest)}\n`
		const fs = yield* Effect.promise(() => import("node:fs/promises"))
		const { dirname } = yield* Effect.promise(() => import("node:path"))
		const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
		yield* Effect.tryPromise({
			try: async () => {
				await fs.mkdir(dirname(path), { recursive: true })
				try {
					await fs.writeFile(temporary, text)
					await fs.rename(temporary, path)
				} catch (cause) {
					await fs.rm(temporary, { force: true }).catch(() => undefined)
					throw cause
				}
			},
			catch: (cause) =>
				new Failure({
					message: `migrate: the layout is applied, but the new manifest could not be written at ${path} (${messageOf(cause)}). The kept manifest is still the last deploy's: run migrate again with this build, which applies no step and then keeps its manifest, before you deploy another build.`,
					exitCode: 1,
				}),
		})
	})

/** A client of the database at `url`, the URL kept redacted. */
const clientOf = (sqlPg: typeof SqlPg, url: string) => sqlPg.PgClient.layer({ url: Redacted.make(url) })

/** The events a run applied to `unit`: its outcome's count, 0 for one that took no step. */
const appliedOf = (report: ProjectionHosting.Drain.DrainReport, unit: string): number => {
	const outcome = Option.getOrUndefined(HashMap.get(report.byUnit, unit))
	return outcome !== undefined && "applied" in outcome ? outcome.applied : 0
}

// --- The commands ---

/**
 * `migrate`, `backfill` and `manifest`, their handlers reaching out through `options`; `loadModule` imports the
 * model module, as `inspect` does.
 */
export const deployCommands = (
	options: DeployOptions,
	loadModule: (file: string) => Effect.Effect<DeployModule, Failure>
) => {
	const importPackage = load(options)
	const moduleArgument = Argument.String("module").pipe(
		Argument.withDescription("The model module, by path: it exports one Model and, beside it, `deploy`.")
	)

	const migrate = Command.make(
		"migrate",
		{
			module: moduleArgument,
			manifest: Flag.String("manifest").pipe(
				Flag.withDescription("Where the deploys keep their manifest (else DEPLOYED_MANIFEST)."),
				Flag.optional
			),
		},
		(flags) =>
			Effect.gen(function* () {
				const env = options.env ?? process.env
				// An empty path (`--manifest "$UNSET"`, or an empty variable) is a missing one: never a first deploy.
				const given = (path: string | undefined) => (path === undefined || path.trim() === "" ? undefined : path)
				const path = Option.isSome(flags.manifest) ? given(flags.manifest.value) : given(env["DEPLOYED_MANIFEST"])
				const url = Option.getOrUndefined(databaseUrl(env))
				const missing = [
					...(url === undefined ? ["set DATABASE_URL to the Postgres connection string"] : []),
					...(path === undefined
						? [
								`${Option.isSome(flags.manifest) ? "--manifest is empty: " : ""}pass --manifest <file> or set DEPLOYED_MANIFEST to the path where the deploys keep their manifest (deploy/manifest.json, say; with no file there, this is a first deploy)`,
							]
						: []),
				]
				if (missing.length > 0) return yield* fail(`migrate: ${missing.join("; and ")}.`)
				yield* guarded(
					Effect.gen(function* () {
						const { model, deploy } = yield* loadModule(flags.module)
						const settings = yield* settingsOf(flags.module, deploy)
						const { Postgres } = yield* importPackage("migrate", "@causalog/postgres")
						const sqlPg = yield* importPackage("migrate", "@effect/sql-pg")
						const previous = yield* keptManifest(path!)

						// Refused with each finding, before anything is written.
						yield* Deployment.gate(model, previous === undefined ? {} : { previous }).pipe(
							Effect.provide(FileSystem.layerNoop({})),
							Effect.mapError(
								(error) =>
									new Failure({
										message: `migrate: ${error.message}\nNothing was applied, and ${path} is as it was.`,
										exitCode: 1,
									})
							)
						)
						const migrated = yield* Postgres.migrate(settings.store).pipe(Effect.provide(clientOf(sqlPg, url!)))
						yield* Console.log(
							migrated.applied.length === 0
								? `${migrated.table}: layout ${migrated.layout}, nothing to apply`
								: [
										`${migrated.table}: layout ${migrated.from} to ${migrated.layout}, ${migrated.applied.length} ${migrated.applied.length === 1 ? "step" : "steps"} applied`,
										...migrated.applied.map((step) => `  ${step.id}  ${step.name}`),
									].join("\n")
						)
						yield* keepManifest(path!, Deployment.manifest(model, { store: Postgres.describe(settings.store) }))
						yield* Console.log(`manifest kept at ${path}`)
					}),
					url
				)
			})
	).pipe(
		Command.withDescription(
			"Gate the deploy against the kept manifest, apply the store's layout to DATABASE_URL, keep the new manifest."
		)
	)

	const backfill = Command.make(
		"backfill",
		{
			module: moduleArgument,
			timeout: Flag.String("timeout").pipe(
				Flag.withDescription("The whole run's budget, setups included (default 10 minutes): \"30 seconds\", \"1 hour\"."),
				Flag.withDefault("10 minutes")
			),
			dropOld: Flag.Boolean("drop-old").pipe(
				Flag.withDescription("Drop the old generations of the warm queries' tables, once no process runs the model that kept them."),
				Flag.withDefault(false)
			),
		},
		(flags) =>
			Effect.gen(function* () {
				const env = options.env ?? process.env
				const budget = Duration.fromInput(flags.timeout as Duration.Input)
				if (Option.isNone(budget)) return yield* fail(`backfill: --timeout is not a duration: ${flags.timeout} ("30 seconds", say).`)
				const url = Option.getOrUndefined(databaseUrl(env))
				if (url === undefined) return yield* fail("backfill: set DATABASE_URL to the Postgres connection string.")
				yield* guarded(
					Effect.gen(function* () {
						const { model, deploy } = yield* loadModule(flags.module)
						const settings = yield* settingsOf(flags.module, deploy)
						const { Postgres } = yield* importPackage("backfill", "@causalog/postgres")
						const sqlPg = yield* importPackage("backfill", "@effect/sql-pg")
						const kept = model.queries.filter((query) => query.materialize?._tag === "AlwaysWarm")
						if (settings.warm === undefined && kept.length > 0)
							yield* Console.log(
								`${kept.map((query) => query.name).join(", ")} ${kept.length === 1 ? "is" : "are"} kept warm, and the module's \`deploy\` export gives no \`warm: { schema }\`: not filled.`
							)
						// The projection packages are imported only for a module with something to fill.
						if (settings.projectors.length === 0 && settings.warm === undefined)
							return yield* Console.log("backfill: the module declares no projector and keeps no query warm: nothing to fill.")
						const { Backfill } = yield* importPackage("backfill", "@causalog/projection-hosting")
						const { Checkpoint, Warm } = yield* importPackage("backfill", "@causalog/projection-postgres")
						const warm = settings.warm === undefined ? [] : Warm.projectors(model, settings.warm)
						const units = [...settings.projectors, ...warm]
						const client = clientOf(sqlPg, url!)
						const store = Postgres.layerServerless(model.events, settings.store).pipe(Layer.provideMerge(client))

						if (units.length === 0) yield* Console.log("backfill: the module keeps no query warm in its warm schema.")
						else {
							const report = yield* Backfill.run(units, {
								budget: budget.value,
								onProgress: ({ unit, checkpoint, head }) => Console.log(`${unit}  ${checkpoint} of ${head}`),
							}).pipe(
								Effect.catchTag("UnitIncomplete", (incomplete) =>
									Effect.gen(function* () {
										const unit = units.find((u) => u.catchUp.id === incomplete.unit)
										const checkpoint =
											incomplete.checkpoint ??
											(unit === undefined
												? 0
												: yield* Checkpoint.readCheckpointState(unit.catchUp.schema, unit.catchUp.id).pipe(
														Effect.map(Option.match({ onNone: () => 0, onSome: (state) => state.checkpoint })),
														Effect.orElseSucceed(() => 0)
													))
										return yield* fail(
											`backfill: ${incomplete.unit} stopped at ${checkpoint} of ${incomplete.head ?? "the head"}: ${incomplete.message}. What it committed is kept: run backfill again to go on from ${checkpoint}.`
										)
									})
								),
								Effect.provide(store)
							)
							const applied = units.reduce((sum, unit) => sum + appliedOf(report, unit.catchUp.id), 0)
							yield* Console.log(
								`backfill: ${units.length} ${units.length === 1 ? "unit" : "units"} at ${report.head}, ${applied} ${applied === 1 ? "event" : "events"} applied`
							)
						}

						if (settings.warm === undefined) return
						const schema = settings.warm
						const old = yield* Warm.leftovers(model, schema).pipe(Effect.provide(client))
						for (const leftover of old) {
							if (flags.dropOld) {
								yield* Warm.drop(leftover, schema).pipe(Effect.provide(client))
								yield* Console.log(`dropped the old generation ${leftover.projector} (${leftover.tables.join(", ")})`)
							} else
								yield* Console.log(
									`kept the old generation ${leftover.projector} (${leftover.tables.join(", ")}): drop it with --drop-old once no process runs the model that kept it`
								)
						}
					}),
					url
				)
			})
	).pipe(
		Command.withDescription(
			"Fill the module's declared projectors and warm queries to the store's head, going on from each one's checkpoint."
		)
	)

	const manifest = Command.make("manifest", { module: moduleArgument }, (flags) =>
		Effect.gen(function* () {
			const { model, deploy } = yield* loadModule(flags.module)
			const settings = yield* settingsOf(flags.module, deploy)
			const { Postgres } = yield* importPackage("manifest", "@causalog/postgres")
			const text = yield* S.encodeEffect(ManifestJson)(Deployment.manifest(model, { store: Postgres.describe(settings.store) }))
			yield* Console.log(JSON.stringify(JSON.parse(text), null, 2))
		})
	).pipe(Command.withDescription("Print the deployment manifest of this build, as migrate keeps it: no database."))

	return [migrate, backfill, manifest] as const
}
