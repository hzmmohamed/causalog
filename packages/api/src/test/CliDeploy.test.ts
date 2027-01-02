/**
 * #212 (L16): the path without Alchemy, as commands. `causalog migrate <module>` gates the deploy against the kept
 * manifest, applies the store's layout and keeps the new manifest; `causalog backfill <module>` fills the module's
 * warm queries and declared projectors, and drops a warm query's old tables only with `--drop-old`; `causalog
 * manifest <module>` prints the manifest, with no database. The module exports its model and, beside it, `deploy`
 * (`fixture-deploy.ts`).
 *
 * The Postgres cases run with `GES_PG_URL` set, each in a database of its own on that server, created here and
 * dropped after. The Postgres packages are not the api package's dependencies on `main`: the test takes their types
 * from their built declarations and their code from their source, by path, as the fixture does.
 */
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Console, Effect, FileSystem, Layer, Redacted, Schema as S } from "effect"
import * as Arr from "effect/Array"
import { SqlClient } from "effect/sql"
import { Deployment, EventStore, Model } from "causalog"
import { DraftEventChain, Sequenced } from "causalog/store"

import { layerNode, main, type MainOptions } from "../cli/Cli.js"
import * as Tally from "./fixture-deploy.js"
import { library } from "./fixture.js"

import type * as PostgresPackage from "../../../postgres/dist/index.js"
import type * as ProjectionPostgres from "../../../projection-postgres/dist/index.js"
import type * as SqlPg from "../../../postgres/node_modules/@effect/sql-pg/dist/PgClient.js"

/** A workspace package's source, by its path from here. */
const source = <T>(path: string): Promise<T> => import(/* @vite-ignore */ new URL(path, import.meta.url).href) as Promise<T>

const { Postgres } = await source<typeof PostgresPackage>("../../../postgres/src/index.ts")
const { Warm } = await source<typeof ProjectionPostgres>("../../../projection-postgres/src/index.ts")
const PgClient = await source<typeof SqlPg>("../../../postgres/node_modules/@effect/sql-pg/dist/PgClient.js")

/** A model module by path, as the commands are given one. */
const modulePath = (file: string) => new URL(file, import.meta.url).pathname
const deployModule = modulePath("./fixture-deploy.ts")
const plainModule = modulePath("./fixture.ts")

/** A fresh directory for manifests and modules the test writes. */
const scratch = () => mkdtempSync(join(tmpdir(), "causalog-cli-deploy-"))

/** A manifest as its file's text. */
const ManifestJson = S.fromJsonString(Deployment.Manifest)

/** The manifest this build of the fixture writes. */
const tallyManifest = () => Deployment.manifest(Tally.default, { store: Postgres.describe(Tally.deploy.store) })

/** Runs the tool on `args`: its exit code, and what it printed on standard output and standard error. */
const cli = (args: ReadonlyArray<string>, options: MainOptions = {}) =>
	Effect.gen(function* () {
		const out: Array<string> = []
		const err: Array<string> = []
		const console: Console.Console = {
			...globalThis.console,
			log: (...values: ReadonlyArray<unknown>) => void out.push(values.join(" ")),
			error: (...values: ReadonlyArray<unknown>) => void err.push(values.join(" ")),
		}
		const code = yield* main(args, { env: {}, ...options }).pipe(
			Effect.provide(layerNode),
			Effect.provideService(Console.Console, console)
		)
		return { code, out: out.join("\n"), err: err.join("\n") }
	})

// --- Postgres ---

const pgUrl = process.env["GES_PG_URL"] || undefined

/** A client of the database at `url`. */
const clientOf = (url: string) => PgClient.layer({ url: Redacted.make(url), maxConnections: 4 })

/** `effect` run against the database at `url`. */
const inDatabase = <A, E>(url: string, effect: Effect.Effect<A, E, SqlClient.SqlClient | SqlPg.PgClient>) =>
	Effect.provide(effect, clientOf(url))

/** A database of its own on `GES_PG_URL`'s server, dropped when the scope closes: its URL. */
const freshDatabase = Effect.acquireRelease(
	Effect.gen(function* () {
		const name = `cli_deploy_${randomUUID().replaceAll("-", "").slice(0, 16)}`
		yield* inDatabase(pgUrl!, Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE DATABASE "${name}"`)))
		const url = new URL(pgUrl!)
		url.pathname = `/${name}`
		return { name, url: url.href }
	}),
	({ name }) =>
		inDatabase(pgUrl!, Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`))).pipe(
			Effect.orDie
		)
)

/** Whether the database at `url` holds the relation `qualified` (`schema.name`). */
const exists = (url: string, qualified: string) =>
	inDatabase(
		url,
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			Effect.map(
				sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [qualified]).withoutTransform,
				(rows) => rows[0]?.present === true
			)
		)
	)

/** A projector's checkpoint in `schema` of the database at `url`: 0 with no row, or no checkpoints table. */
const checkpointOf = (url: string, schema: string, id: string) =>
	Effect.gen(function* () {
		if (!(yield* exists(url, `${schema}.projection_checkpoints`))) return 0
		return yield* inDatabase(
			url,
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				Effect.map(
					sql.unsafe<{ readonly n: number }>(
						`SELECT last_sequence_number::float8 AS n FROM "${schema}".projection_checkpoints WHERE projection_id = $1`,
						[id]
					).withoutTransform,
					(rows) => rows[0]?.n ?? 0
				)
			)
		)
	})

/** How many events the fixture's counter applied, and the most times any one was. */
const appliedOf = (url: string) =>
	inDatabase(
		url,
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			Effect.map(
				sql.unsafe<{ readonly rows: number; readonly most: number | null }>(
					`SELECT count(*)::int AS rows, max(times)::int AS most FROM "${Tally.projectorSchema}".applied`
				).withoutTransform,
				(rows) => ({ rows: rows[0]?.rows ?? 0, most: rows[0]?.most ?? 0 })
			)
		)
	)

/** The fixture's store in the database at `url`, its layout applied: appends `count` events, answers the head. */
const appendCounted = (url: string, count: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		yield* Effect.forEach(
			Arr.chunksOf(Arr.range(1, count), 250),
			(ns) =>
				store.append(
					DraftEventChain.concat(
						Arr.map(ns, (n) => DraftEventChain.make(Tally.tallyRegistry).add({ tag: "Counted", payload: { n }, backlinks: {} }))
					)
				),
			{ discard: true }
		)
		return yield* Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current)
	}).pipe(Effect.provide(Postgres.layer(Tally.tallyRegistry, Tally.deploy.store).pipe(Layer.provideMerge(clientOf(url)))))

/** The names of the layout steps a fresh database takes, from `Postgres.migrate` on a database of their own. */
const freshSteps = Effect.gen(function* () {
	const reference = yield* freshDatabase
	const migrated = yield* inDatabase(reference.url, Postgres.migrate(Tally.deploy.store))
	return { layout: migrated.layout, steps: migrated.applied.map((step) => step.name) }
})

/** The id of the warm unit `model`'s `Counts` has in the fixture's warm schema. */
const warmUnitOf = (model: Model.Model) => {
	const [unit] = Warm.projectors(model, { schema: Tally.warmSchema })
	if (unit === undefined) throw new Error(`${model.name} keeps no warm query`)
	return unit.catchUp.id
}

/** The lines of `text` that name `unit`. */
const linesOf = (text: string, unit: string) => text.split("\n").filter((line) => line.includes(unit))

/** A database no deploy reaches, whose URL holds a password. */
const unreachable = "postgres://causalog:s3cret-word@127.0.0.1:1/none"

describe("#212: the deploy commands", () => {
	// Live services: a backfill's budget is measured on the clock, which `it.effect`'s TestClock holds still.
	describe.skipIf(pgUrl === undefined)("on Postgres", { timeout: 60_000 }, () => {
		it.live("#212: causalog migrate gates the deploy, applies the schema and keeps the manifest", () =>
			Effect.gen(function* () {
				const { layout, steps } = yield* freshSteps
				expect(steps.length).toBeGreaterThan(0)
				const table = `public.${Tally.tableName}`
				const expected = tallyManifest()

				// From the variables: a first deploy (no file at DEPLOYED_MANIFEST).
				const db = yield* freshDatabase
				const path = join(scratch(), "manifest.json")
				const env = { DATABASE_URL: db.url, DEPLOYED_MANIFEST: path }
				const first = yield* cli(["migrate", deployModule], { env })
				expect(first.err).toBe("")
				expect(first.code).toBe(0)
				expect(yield* exists(db.url, table)).toBe(true)
				const stored = yield* inDatabase(db.url, Postgres.layout(Tally.deploy.store))
				expect(stored.layout).toBe(layout)
				expect(stored.ddlHash).toBe(Postgres.describe(Tally.deploy.store).ddlHash)
				expect(first.out).toContain(Tally.tableName)
				expect(first.out).toContain(String(layout))
				for (const step of steps) expect(first.out).toContain(step)
				expect(existsSync(path)).toBe(true)
				expect(yield* S.decodeUnknownEffect(ManifestJson)(readFileSync(path, "utf8"))).toEqual(expected)

				// Again: nothing to apply, and the manifest kept is the same.
				const again = yield* cli(["migrate", deployModule], { env })
				expect(again.err).toBe("")
				expect(again.code).toBe(0)
				expect(again.out).toContain(Tally.tableName)
				for (const step of steps) expect(again.out).not.toContain(step)
				expect(yield* S.decodeUnknownEffect(ManifestJson)(readFileSync(path, "utf8"))).toEqual(expected)

				// With --manifest in place of DEPLOYED_MANIFEST: the same.
				const other = yield* freshDatabase
				const flagged = join(scratch(), "manifest.json")
				const byFlag = yield* cli(["migrate", deployModule, "--manifest", flagged], { env: { DATABASE_URL: other.url } })
				expect(byFlag.err).toBe("")
				expect(byFlag.code).toBe(0)
				expect(yield* exists(other.url, table)).toBe(true)
				expect(byFlag.out).toContain(Tally.tableName)
				expect(byFlag.out).toContain(String(layout))
				for (const step of steps) expect(byFlag.out).toContain(step)
				expect(yield* S.decodeUnknownEffect(ManifestJson)(readFileSync(flagged, "utf8"))).toEqual(expected)
				const byFlagAgain = yield* cli(["migrate", deployModule, "--manifest", flagged], { env: { DATABASE_URL: other.url } })
				expect(byFlagAgain.code).toBe(0)
				for (const step of steps) expect(byFlagAgain.out).not.toContain(step)
			})
		)

		it.live("#212: a refused deploy writes nothing", () =>
			Effect.gen(function* () {
				const table = `public.${Tally.tableName}`

				// A kept manifest whose registry the module's cannot read: a revision ahead of the module's.
				const db = yield* freshDatabase
				const ahead = JSON.parse(yield* S.encodeEffect(ManifestJson)(tallyManifest())) as {
					registry: { description: Record<string, { revision: number }> }
				}
				ahead.registry.description["Counted"]!.revision = 5
				const keptText = `${JSON.stringify(ahead)}\n`
				const path = join(scratch(), "manifest.json")
				writeFileSync(path, keptText)
				const previous = yield* S.decodeUnknownEffect(ManifestJson)(keptText)
				const findings = yield* Deployment.check(Tally.default, { previous }).pipe(Effect.provide(FileSystem.layerNoop({})))
				expect(findings.length).toBeGreaterThan(0)
				const refused = yield* cli(["migrate", deployModule], { env: { DATABASE_URL: db.url, DEPLOYED_MANIFEST: path } })
				expect(refused.code).toBe(1)
				for (const finding of findings) expect(refused.err).toContain(finding.message)
				expect(readFileSync(path, "utf8")).toBe(keptText)
				expect(yield* exists(db.url, table)).toBe(false)

				// A file that is not a version 2 manifest: refused by its name, and nothing written.
				const v1 = `${JSON.stringify({ version: 1, model: "Tally", registry: { fingerprint: "bciq-old" }, queries: [] })}\n`
				const v1Path = join(scratch(), "manifest.json")
				writeFileSync(v1Path, v1)
				const notV2 = yield* cli(["migrate", deployModule], { env: { DATABASE_URL: db.url, DEPLOYED_MANIFEST: v1Path } })
				expect(notV2.code).toBe(1)
				expect(notV2.err).toContain(v1Path)
				expect(readFileSync(v1Path, "utf8")).toBe(v1)
				const garbled = join(scratch(), "manifest.json")
				writeFileSync(garbled, "not a manifest\n")
				const notJson = yield* cli(["migrate", deployModule, "--manifest", garbled], { env: { DATABASE_URL: db.url } })
				expect(notJson.code).toBe(1)
				expect(notJson.err).toContain(garbled)
				expect(readFileSync(garbled, "utf8")).toBe("not a manifest\n")
				expect(yield* exists(db.url, table)).toBe(false)

				// Without DATABASE_URL, or without a manifest path: each names what to set.
				const fresh = join(scratch(), "manifest.json")
				const noDatabase = yield* cli(["migrate", deployModule], { env: { DEPLOYED_MANIFEST: fresh } })
				expect(noDatabase.code).toBe(1)
				expect(noDatabase.err).toContain("DATABASE_URL")
				expect(existsSync(fresh)).toBe(false)
				const noManifest = yield* cli(["migrate", deployModule], { env: { DATABASE_URL: db.url } })
				expect(noManifest.code).toBe(1)
				expect(noManifest.err).toContain("DEPLOYED_MANIFEST")
				expect(noManifest.err).toContain("--manifest")
				expect(yield* exists(db.url, table)).toBe(false)
			})
		)

		it.live("#212: causalog backfill fills the module's warm queries and projectors", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				const head = yield* appendCounted(db.url, 500)
				expect(head).toBeGreaterThan(0)
				const env = { DATABASE_URL: db.url }
				const warmUnit = warmUnitOf(Tally.default)
				const units = [
					{ id: Tally.projectorId, schema: Tally.projectorSchema },
					{ id: warmUnit, schema: Tally.warmSchema },
				]

				// A timeout that ends first: it names a unit and that unit's checkpoint.
				const cut = yield* cli(["backfill", deployModule, "--timeout", "1 millis"], { env })
				expect(cut.code).toBe(1)
				const named = units.filter((unit) => cut.err.includes(unit.id))
				expect(named.length).toBeGreaterThan(0)
				const checkpoints = yield* Effect.forEach(named, (unit) => checkpointOf(db.url, unit.schema, unit.id))
				expect(checkpoints.some((checkpoint) => new RegExp(`\\b${checkpoint}\\b`).test(cut.err))).toBe(true)

				// The fill: a progress line per unit, the last of each at the head; both checkpoints at the head.
				const filled = yield* cli(["backfill", deployModule], { env })
				expect(filled.err).toBe("")
				expect(filled.code).toBe(0)
				for (const unit of units) {
					const lines = linesOf(filled.out, unit.id)
					expect(lines.length, unit.id).toBeGreaterThan(0)
					expect(lines.at(-1), unit.id).toContain(String(head))
					expect(yield* checkpointOf(db.url, unit.schema, unit.id)).toBe(head)
				}
				expect(yield* appliedOf(db.url)).toEqual({ rows: 500, most: 1 })

				// Again: no event applied.
				const again = yield* cli(["backfill", deployModule], { env })
				expect(again.code).toBe(0)
				expect(yield* appliedOf(db.url)).toEqual({ rows: 500, most: 1 })
				for (const unit of units) expect(yield* checkpointOf(db.url, unit.schema, unit.id)).toBe(head)

				// The query's fold changed: the old generation is printed and kept; with --drop-old, dropped.
				const changedModule = join(scratch(), "changed.ts")
				writeFileSync(
					changedModule,
					`import { changed, deploy } from ${JSON.stringify(deployModule)}\nexport default changed.model\nexport { deploy }\n`
				)
				const newUnit = warmUnitOf(Tally.changed.model)
				expect(newUnit).not.toBe(warmUnit)
				const leftovers = () => inDatabase(db.url, Warm.leftovers(Tally.changed.model, { schema: Tally.warmSchema }))
				const [old] = yield* leftovers()
				expect(old?.projector).toBe(warmUnit)
				const oldTable = `${Tally.warmSchema}.${old!.tables[0]!}`

				const kept = yield* cli(["backfill", changedModule], { env })
				expect(kept.err).toBe("")
				expect(kept.code).toBe(0)
				expect(kept.out).toContain(warmUnit)
				expect(yield* checkpointOf(db.url, Tally.warmSchema, newUnit)).toBe(head)
				expect((yield* leftovers()).map((leftover) => leftover.projector)).toEqual([warmUnit])
				expect(yield* exists(db.url, oldTable)).toBe(true)

				const dropped = yield* cli(["backfill", changedModule, "--drop-old"], { env })
				expect(dropped.err).toBe("")
				expect(dropped.code).toBe(0)
				expect(dropped.out).toContain(warmUnit)
				expect(yield* leftovers()).toEqual([])
				expect(yield* exists(db.url, oldTable)).toBe(false)
				expect(yield* checkpointOf(db.url, Tally.warmSchema, newUnit)).toBe(head)
				expect(yield* appliedOf(db.url)).toEqual({ rows: 500, most: 1 })
			})
		)
	})

	it.effect("#212: causalog manifest prints what Deployment.manifest gives", () =>
		Effect.gen(function* () {
			const printed = yield* cli(["manifest", deployModule], { env: {} })
			expect(printed.err).toBe("")
			expect(printed.code).toBe(0)
			expect(yield* S.decodeUnknownEffect(ManifestJson)(printed.out)).toEqual(tallyManifest())

			// A module with no deploy export: the default table's.
			const plain = yield* cli(["manifest", plainModule], { env: {} })
			expect(plain.err).toBe("")
			expect(plain.code).toBe(0)
			expect(yield* S.decodeUnknownEffect(ManifestJson)(plain.out)).toEqual(
				Deployment.manifest(library, { store: Postgres.describe() })
			)
		})
	)

	it.effect("#212: a missing Postgres package is named, and no connection string is printed", () =>
		Effect.gen(function* () {
			const manifest = join(scratch(), "manifest.json")
			const env = { DATABASE_URL: unreachable, DEPLOYED_MANIFEST: manifest }

			// @causalog/postgres fails to import: migrate names the package to install.
			const importPackage = (name: string): Promise<unknown> =>
				name === "@causalog/postgres"
					? Promise.reject(new Error(`Cannot find package '${name}' imported from the causalog command`))
					: import(/* @vite-ignore */ name)
			const withoutPostgres: MainOptions = { env, importPackage }
			const missing = yield* cli(["migrate", deployModule], withoutPostgres)
			expect(missing.code).toBe(1)
			expect(missing.err).toContain("@causalog/postgres")
			expect(existsSync(manifest)).toBe(false)

			// A database that cannot be reached: neither command prints the URL's password.
			const migrate = yield* cli(["migrate", deployModule], { env })
			expect(migrate.code).toBe(1)
			expect(migrate.err).not.toBe("")
			const backfill = yield* cli(["backfill", deployModule], { env: { DATABASE_URL: unreachable } })
			expect(backfill.code).toBe(1)
			expect(backfill.err).not.toBe("")
			for (const run of [migrate, backfill]) {
				expect(run.out).not.toContain("s3cret-word")
				expect(run.err).not.toContain("s3cret-word")
			}
		})
	)

	it.effect("#212: inspect reads a module that also exports its deploy settings", () =>
		Effect.gen(function* () {
			const { code, out } = yield* cli(["inspect", deployModule, "Counts"])
			expect(code).toBe(0)
			expect(out).toBe(Model.kit(Tally.tallyRegistry).Query.toCypher(Tally.Counts as never))
		})
	)
})

// The tests beyond the criteria read these too.
import { chmodSync, readdirSync } from "node:fs"

/** Under root, `chmod` does not stop a write, so the tests that make a write fail with it are skipped. */
const asRoot = process.getuid?.() === 0

/** A module in a scratch directory that re-exports the fixture's model with `deploy` as `source` writes it. */
const moduleWith = (deploySource: string) => {
	const file = join(scratch(), "module.ts")
	writeFileSync(
		file,
		`import tally, { deploy as fixture } from ${JSON.stringify(deployModule)}\nexport default tally\nvoid fixture\nexport const deploy = ${deploySource}\n`
	)
	return file
}

describe("#212: the deploy commands, beyond the criteria", () => {
	describe.skipIf(pgUrl === undefined)("on Postgres", { timeout: 60_000 }, () => {
		it.live("backfill goes on from each unit's checkpoint, and fills no warm query without a warm schema", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				const env = { DATABASE_URL: db.url }
				const first = yield* appendCounted(db.url, 500)
				expect((yield* cli(["backfill", deployModule], { env })).code).toBe(0)
				expect(yield* checkpointOf(db.url, Tally.projectorSchema, Tally.projectorId)).toBe(first)

				// 300 more: the next run starts at the last one's head and applies only the new events.
				const head = yield* appendCounted(db.url, 300)
				const resumed = yield* cli(["backfill", deployModule], { env })
				expect(resumed.err).toBe("")
				expect(resumed.code).toBe(0)
				for (const unit of [Tally.projectorId, warmUnitOf(Tally.default)]) {
					const lines = linesOf(resumed.out, unit)
					expect(lines[0], unit).toContain(`${first} of ${head}`)
					expect(lines.at(-1), unit).toContain(`${head} of ${head}`)
				}
				expect(resumed.out).toContain("600 events applied")
				expect(yield* appliedOf(db.url)).toEqual({ rows: 800, most: 1 })

				// No `warm` in the deploy export: the projector is filled, the warm query named as not filled.
				const noWarm = yield* cli(["backfill", moduleWith(`{ store: fixture.store, projectors: fixture.projectors }`)], { env })
				expect(noWarm.code).toBe(0)
				expect(noWarm.out).toContain("Counts is kept warm")
				expect(noWarm.out).not.toContain(warmUnitOf(Tally.default))
				expect(linesOf(noWarm.out, Tally.projectorId).at(-1)).toContain(`${head} of ${head}`)
			})
		)

		it.live("an empty --manifest is refused as a missing one, before the layout", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				// What `--manifest "$MANIFEST"` becomes with the variable unset: no path, so no gate either.
				for (const given of ["", "  "]) {
					const run = yield* cli(["migrate", deployModule, "--manifest", given], { env: { DATABASE_URL: db.url } })
					expect(run.code).toBe(1)
					expect(run.err).toContain("--manifest is empty")
				}
				// The flag wins over the variable, so an empty one is refused even with DEPLOYED_MANIFEST set.
				const withVariable = yield* cli(["migrate", deployModule, "--manifest", ""], {
					env: { DATABASE_URL: db.url, DEPLOYED_MANIFEST: join(scratch(), "manifest.json") },
				})
				expect(withVariable.code).toBe(1)
				expect(withVariable.err).toContain("--manifest is empty")
				expect(yield* exists(db.url, `public.${Tally.tableName}`)).toBe(false)
			})
		)

		it.live("migrate prints none of the store's INFO lines", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				const run = yield* cli(["migrate", deployModule, "--manifest", join(scratch(), "manifest.json")], {
					env: { DATABASE_URL: db.url },
				})
				expect(run.code).toBe(0)
				expect(`${run.out}\n${run.err}`).not.toContain("eventstore")
			})
		)

		it.live.skipIf(asRoot)("a manifest that cannot be written says the layout is applied, and leaves no file", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				const dir = scratch()
				chmodSync(dir, 0o555)
				const path = join(dir, "manifest.json")
				const run = yield* cli(["migrate", deployModule, "--manifest", path], { env: { DATABASE_URL: db.url } })
				chmodSync(dir, 0o755)
				expect(run.code).toBe(1)
				expect(run.err).toContain("the layout is applied")
				expect(run.err).toContain("still the last deploy's")
				expect(yield* exists(db.url, `public.${Tally.tableName}`)).toBe(true)
				expect(readdirSync(dir)).toEqual([])
			})
		)

		it.live.skipIf(asRoot)("the kept manifest is replaced by a rename, never written in place", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				const path = join(scratch(), "manifest.json")
				const env = { DATABASE_URL: db.url }
				expect((yield* cli(["migrate", deployModule, "--manifest", path], { env })).code).toBe(0)
				// A file that cannot be written in place: a new one renamed over it still replaces it.
				chmodSync(path, 0o444)
				const again = yield* cli(["migrate", deployModule, "--manifest", path], { env })
				expect(again.err).toBe("")
				expect(again.code).toBe(0)
				expect(yield* S.decodeUnknownEffect(ManifestJson)(readFileSync(path, "utf8"))).toEqual(tallyManifest())
				expect(readdirSync(join(path, ".."))).toEqual(["manifest.json"])
			})
		)

		it.live("migrate makes the manifest's directory", () =>
			Effect.gen(function* () {
				const db = yield* freshDatabase
				const path = join(scratch(), "deploy", "kept", "manifest.json")
				const migrated = yield* cli(["migrate", deployModule, "--manifest", path], { env: { DATABASE_URL: db.url } })
				expect(migrated.err).toBe("")
				expect(migrated.code).toBe(0)
				expect(yield* S.decodeUnknownEffect(ManifestJson)(readFileSync(path, "utf8"))).toEqual(tallyManifest())
			})
		)
	})

	it.effect("a deploy export the commands cannot read is refused, naming what is wrong", () =>
		Effect.gen(function* () {
			const misspelt = yield* cli(["manifest", moduleWith(`{ stor: { tableName: "x" } }`)])
			expect(misspelt.code).toBe(1)
			expect(misspelt.err).toContain("stor")
			const notProjectors = yield* cli(["manifest", moduleWith(`{ projectors: [{ id: "x" }] }`)])
			expect(notProjectors.code).toBe(1)
			expect(notProjectors.err).toContain("projectors")
			const noSchema = yield* cli(["manifest", moduleWith(`{ warm: {} }`)])
			expect(noSchema.code).toBe(1)
			expect(noSchema.err).toContain("warm")
		})
	)

	it.effect("backfill names a timeout that is not a duration, and a missing DATABASE_URL", () =>
		Effect.gen(function* () {
			const badTimeout = yield* cli(["backfill", deployModule, "--timeout", "soon"], { env: { DATABASE_URL: unreachable } })
			expect(badTimeout.code).toBe(1)
			expect(badTimeout.err).toContain("--timeout")
			const noDatabase = yield* cli(["backfill", deployModule], { env: {} })
			expect(noDatabase.code).toBe(1)
			expect(noDatabase.err).toContain("DATABASE_URL")
		})
	)

	it.effect("warm's unknown keys are refused by name", () =>
		Effect.gen(function* () {
			const run = yield* cli(["manifest", moduleWith(`{ warm: { schema: "w", shcema: "x" } }`)])
			expect(run.code).toBe(1)
			expect(run.err).toContain("warm.shcema")
		})
	)

	/** A URL whose password needs percent-encoding, and the password itself. */
	const secretUrl = "postgres://causalog:s3cret%40word@127.0.0.1:1/none"
	const secrets = ["s3cret", "s3cret%40word", "s3cret@word", secretUrl]

	/** `@effect/sql-pg` whose client logs at `info` and `warning` and then fails (or dies) holding the URL and password. */
	const leakyDriver = (how: "fail" | "die") => ({
		PgClient: {
			layer: (options: { readonly url: Redacted.Redacted<string> }) => {
				const url = Redacted.value(options.url)
				const error = new Error(`cannot connect to ${url} as causalog with password s3cret@word`)
				return Layer.effectDiscard(
					Effect.gen(function* () {
						yield* Effect.logInfo(`eventstore init: connecting to ${url}`)
						yield* Effect.logWarning(`retrying ${url}`)
						return yield* how === "fail" ? Effect.fail(error) : Effect.die(error)
					})
				)
			},
		},
	})

	for (const how of ["fail", "die"] as const)
		it.effect(`no stream holds the URL or its password when the driver ${how === "fail" ? "fails" : "dies"} with them`, () =>
			Effect.gen(function* () {
				const importPackage = (name: string): Promise<unknown> =>
					name === "@effect/sql-pg" ? Promise.resolve(leakyDriver(how)) : import(/* @vite-ignore */ name)
				const env = { DATABASE_URL: secretUrl, DEPLOYED_MANIFEST: join(scratch(), "manifest.json") }
				for (const command of ["migrate", "backfill"]) {
					const run = yield* cli([command, deployModule], { env, importPackage })
					expect(run.code, command).toBe(1)
					expect(run.err, command).toContain("cannot connect to")
					// The warning is printed, scrubbed; the info line is not.
					expect(run.err, command).toContain("retrying ***")
					expect(`${run.out}\n${run.err}`, command).not.toContain("eventstore init")
					for (const secret of secrets) {
						expect(run.out, `${command}: ${secret}`).not.toContain(secret)
						expect(run.err, `${command}: ${secret}`).not.toContain(secret)
					}
				}
			})
		)

	it.effect("a missing projection package is named by backfill", () =>
		Effect.gen(function* () {
			const importPackage = (name: string): Promise<unknown> =>
				name === "@causalog/projection-hosting" ? Promise.reject(new Error("not installed")) : import(/* @vite-ignore */ name)
			const missing = yield* cli(["backfill", deployModule], { env: { DATABASE_URL: unreachable }, importPackage })
			expect(missing.code).toBe(1)
			expect(missing.err).toContain("npm install @causalog/projection-hosting")
		})
	)
})
