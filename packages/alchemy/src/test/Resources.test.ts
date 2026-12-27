/**
 * The root entry's resources (#534, AL-2 and AL-8): a gate is `Causalog.Gate(id, { model, … })`, a resource under
 * the id it is given, as `Causalog.StoreSchema(id, { model, … })` is; the entry names each resource once, beside its
 * provider; the package's subpaths keep Alchemy's casing; and no shipped text names the gate or the Postgres Layers
 * by their old names.
 */
import { describe, expect, it } from "@effect/vitest"
import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { Deployment } from "causalog"
import { libraryRegistry } from "@causalog/testing/store"

import * as Causalog from "../index.js"
import { bare, library, revised, Weakened, withGateFiles, withReviews } from "./fixtures.js"
import { describePg, pgUrl, testStack, typesOf } from "./harness.js"

/** The repository's root, four levels above this file. */
const root = fileURLToPath(new URL("../../../../", import.meta.url))

/** What a stack deploys: a resource's constructor, run in the stack's program. */
type Deployable = Effect.Effect<unknown, never, unknown>

/** The tags of the findings of the core's `DeployRefused`. */
const tagsOf = (error: unknown): ReadonlyArray<string> => {
	expect(error).toBeInstanceOf(Deployment.DeployRefused)
	return (error as Deployment.DeployRefused).findings.map((finding) => finding._tag)
}

describe("Causalog.Gate", () => {
	it.effect.fails("#534: a gate is a resource under the id it is given", () =>
		Effect.gen(function* () {
			// Two gates of one model in one stack are two resources, each under its id.
			const stack = testStack()
			// @ts-expect-error #534: not built yet
			const first: Deployable = Causalog.Gate("FirstGate", { model: library() })
			// @ts-expect-error #534: not built yet
			const second: Deployable = Causalog.Gate("SecondGate", { model: library() })
			const program = Effect.all([first, second])
			expect((yield* stack.deploy(program)).actions).toEqual({ FirstGate: "create", SecondGate: "create" })
			expect(typesOf(stack)).toEqual({ FirstGate: "Causalog.Gate", SecondGate: "Causalog.Gate" })
			expect(yield* stack.plan(program)).toEqual({ FirstGate: "noop", SecondGate: "noop" })

			// The evolution is checked against the registry recorded under the same id.
			const deployed = testStack()
			// @ts-expect-error #534: not built yet
			const onRevised: Deployable = Causalog.Gate("LibraryGate", { model: bare(revised) })
			yield* deployed.deploy(onRevised)
			// @ts-expect-error #534: not built yet
			const older: Deployable = Causalog.Gate("LibraryGate", { model: bare(libraryRegistry) })
			expect(tagsOf(yield* Effect.flip(deployed.plan(older)))).toEqual(["RegistryIncompatible"])
			// @ts-expect-error #534: not built yet
			const other: Deployable = Causalog.Gate("OtherGate", { model: bare(libraryRegistry) })
			expect(yield* deployed.plan(other)).toEqual({ OtherGate: "create" })
		})
	)

	it.effect.fails("#534: a gate's checks are given beside its model", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				// The domain lint: a cross-domain link the baseline lacks.
				// @ts-expect-error #534: not built yet
				const reviews: Deployable = Causalog.Gate("ReviewsGate", { model: bare(withReviews), domains: { baseline: files.baseline } })
				const refused = yield* Effect.flip(testStack().deploy(reviews))
				expect(tagsOf(refused)).toEqual(["DomainLintUnaccepted"])
				expect((refused as Deployment.DeployRefused).model).toBe("Library")

				// The rule lock: a locked rule weakened.
				const stack = testStack()
				// @ts-expect-error #534: not built yet
				const locked: Deployable = Causalog.Gate("LockedGate", { model: library(), lock: files.lock })
				yield* stack.deploy(locked)
				// @ts-expect-error #534: not built yet
				const weakened: Deployable = Causalog.Gate("LockedGate", { model: library(Weakened), lock: files.lock })
				expect(tagsOf(yield* Effect.flip(stack.plan(weakened)))).toEqual(["RuleLockBroken"])
			})
		)
	)
})

describe("the root entry", () => {
	it.fails("#534: the root entry names each resource once, beside its provider", async () => {
		const entry: Record<string, unknown> = await import("../index.js")
		const keys = Object.keys(entry)
		expect(keys).toEqual(expect.arrayContaining(["Gate", "GateProvider", "StoreSchema", "StoreSchemaProvider", "providers"]))
		expect(keys.filter((key) => ["gate", "GateResource", "StoreSchemaResource"].includes(key))).toEqual([])
		expect(typeof entry["Gate"]).toBe("function")
		expect(typeof entry["StoreSchema"]).toBe("function")
	})

	it("#534: the alchemy package's entries keep Alchemy's casing", async () => {
		const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
			readonly exports: Record<string, unknown>
		}
		expect(Object.keys(manifest.exports)).toEqual([".", "./Cloudflare", "./Aws", "./package.json"])
		expect(Object.keys(await import("../Cloudflare.js")).length).toBeGreaterThan(0)
		expect(Object.keys(await import("../Aws.js")).length).toBeGreaterThan(0)
	})
})

/** The old names of the gate, its raw resources and the two Postgres Layers. */
const oldNames = /\b(Causalog|Graph)\.(gate|GateResource|StoreSchemaResource)\b|\bCausalog(Cloudflare|Aws)\.postgres\b/

/** The shipped text: the packages' sources outside their tests, their READMEs, the examples and the docs site. */
const isShipped = (path: string): boolean => {
	if (/^packages\/[^/]+\/src\/.*\.ts$/.test(path))
		return !/(^|\/)test\//.test(path) && !path.endsWith(".test.ts") && !path.endsWith(".test.types.ts")
	if (/^packages\/[^/]+\/README\.md$/.test(path)) return true
	if (/^examples\/.*\.(ts|md)$/.test(path)) return true
	if (/^docs-site\/.*\.(md|ts|vue)$/.test(path)) return !path.startsWith("docs-site/reference/")
	return false
}

describe("the old names in shipped text", () => {
	it.fails("#534: no shipped text names the gate or the Postgres Layers by their old names", () => {
		// Controls: the pattern matches what it claims to.
		expect(oldNames.test("yield* Causalog.gate(Company)")).toBe(true)
		expect(oldNames.test("CausalogAws.postgres(cluster, { registry })")).toBe(true)
		expect(oldNames.test('Causalog.Gate("CompanyGate", { model: Company })')).toBe(false)
		expect(oldNames.test("CausalogCloudflare.layerPostgres(company, db)")).toBe(false)

		const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(isShipped)
		expect(files.length, "the walk reads the shipped text").toBeGreaterThanOrEqual(400)
		expect(files.filter((path) => oldNames.test(readFileSync(join(root, path), "utf8")))).toEqual([])
	})
})

const tables = ["alchemy_resources_events", "alchemy_resources_review_events"]

/** Drops every table of the stores this file deploys. */
const dropTables = Effect.gen(function* () {
	const sql = yield* PgClient.PgClient
	for (const table of tables)
		yield* sql.unsafe(
			`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_devices", "${table}_aliases", "${table}_quarantine", "${table}_schema_meta" CASCADE`
		)
}).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(pgUrl ?? "postgres://unset") })), Effect.scoped)

describePg("Causalog.StoreSchema under its id", () => {
	it.effect("#534: a store schema is recorded under the id it is given, as Causalog.StoreSchema", () =>
		Effect.gen(function* () {
			yield* dropTables
			const cases = [
				{ id: "CatalogEvents", model: library(), tableName: "alchemy_resources_events" },
				{ id: "ReviewEvents", model: bare(withReviews), tableName: "alchemy_resources_review_events" },
			] as const
			for (const c of cases) {
				const stack = testStack()
				const program = Causalog.StoreSchema(c.id, { model: c.model, url: pgUrl!, store: { tableName: c.tableName } })
				expect((yield* stack.deploy(program)).actions, c.id).toEqual({ [c.id]: "create" })
				expect(typesOf(stack), c.id).toEqual({ [c.id]: "Causalog.StoreSchema" })
				expect(yield* stack.plan(program), c.id).toEqual({ [c.id]: "noop" })
			}
		})
	)
})
