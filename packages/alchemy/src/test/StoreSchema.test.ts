/**
 * `Graph.StoreSchema` (L07) under `alchemy dev` (its local provider, over `GES_PG_URL`): the first deploy applies
 * the store's layout, a second with nothing changed plans nothing; a deploy from an older library over a newer
 * layout fails with both versions named, at plan time (the deployed props) and at apply time (the database); a
 * failing gate applies nothing.
 */
import { describe, expect, it } from "@effect/vitest"
import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted, Schema as S } from "effect"

import { Deployment, Model } from "causalog"
import { StoreLayoutTooNew } from "causalog/store"
import { postgresStoreSchema, readStoreSchema } from "@causalog/postgres"

import * as Graph from "../index.js"
import { Resource } from "../internal/alchemy.js"
import { bare, library, OpenLoans, withGateFiles, withReviews } from "./fixtures.js"
import { libraryRegistry } from "@causalog/testing/store"
import { describePg, pgUrl, retype, testStack, typesOf } from "./harness.js"

/** The resource under `StoreSchema`, by its type: what a newer library would deploy under the same type. */
const StoreSchemaResource = Resource<Graph.StoreSchema>("Causalog.StoreSchema")

const table = "alchemy_store_schema_events"
const store = { tableName: table, trackPending: true }
/** The layout this library writes. */
const POSTGRES_LAYOUT_VERSION = postgresStoreSchema().layout

const db = <A, E>(effect: Effect.Effect<A, E, PgClient.PgClient>) =>
	effect.pipe(Effect.provide(PgClient.layer({ url: Redacted.make(pgUrl!) })), Effect.scoped)

const clean = db(
	Effect.gen(function* () {
		const sql = yield* PgClient.PgClient
		yield* sql.unsafe(
			`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_devices", "${table}_aliases", "${table}_quarantine", "${table}_schema_meta" CASCADE`
		)
	})
)

const schemaOf = (options: Omit<Graph.StoreSchemaOptions, "url" | "store"> = { model: library() }) =>
	Graph.StoreSchema("Events", { url: pgUrl!, store, ...options })

describePg("Graph.StoreSchema", () => {
	it.effect("applies the layout once, then plans nothing for an unchanged second deploy", () =>
		Effect.gen(function* () {
			yield* clean
			const stack = testStack()
			const first = yield* stack.deploy(Effect.map(schemaOf(), (s) => ({ layout: s.layout, applied: s.applied })))
			expect(first.actions).toEqual({ Events: "create" })
			expect(first.output).toEqual({ layout: POSTGRES_LAYOUT_VERSION, applied: ["1 baseline", "2 per-table object names", "3 payload_revision", "4 sync_verdicts", "5 device_ledger", "6 device_registries", "7 aliases", "8 quarantine"] })
			expect(yield* db(readStoreSchema(store))).toEqual({ table, layout: POSTGRES_LAYOUT_VERSION, ddlHash: postgresStoreSchema(store).ddlHash })

			expect(yield* stack.plan(schemaOf())).toEqual({ Events: "noop" })
			expect((yield* stack.deploy(schemaOf())).actions).toEqual({ Events: "noop" })
			// Another structure (no sync table) is an update, applied over the same database.
			expect(yield* stack.plan(Graph.StoreSchema("Events", { model: library(), url: pgUrl!, store: { tableName: table } }))).toEqual({ Events: "update" })
		})
	)

	it.effect("fails at plan time when the deployed props carry a newer layout, naming both versions", () =>
		Effect.gen(function* () {
			yield* clean
			const stack = testStack()
			// What a newer library deployed: the same store at layout n+1.
			yield* stack.deploy(
				StoreSchemaResource("Events", {
					table,
					ddlHash: "a newer library's",
					layout: POSTGRES_LAYOUT_VERSION + 1,
					syncTable: true,
					registry: "a newer library's",
					options: store,
					url: pgUrl!,
				})
			)
			const error = yield* Effect.flip(stack.deploy(schemaOf()))
			expect(error).toBeInstanceOf(StoreLayoutTooNew)
			expect((error as StoreLayoutTooNew).message).toContain(
				`layout ${POSTGRES_LAYOUT_VERSION + 1}, newer than the ${POSTGRES_LAYOUT_VERSION} this code knows`
			)
		})
	)

	it.effect("fails at apply time when the database records a newer layout, naming both versions", () =>
		Effect.gen(function* () {
			yield* clean
			yield* testStack().deploy(schemaOf())
			yield* db(
				Effect.gen(function* () {
					const sql = yield* PgClient.PgClient
					yield* sql.unsafe(`UPDATE "${table}_schema_meta" SET value = '${POSTGRES_LAYOUT_VERSION + 1}' WHERE key = 'layout_version'`)
				})
			)
			// Another machine's state (or a lost one): the database is all it can read.
			const error = yield* Effect.flip(testStack().deploy(schemaOf()))
			expect(error).toBeInstanceOf(StoreLayoutTooNew)
			expect((error as StoreLayoutTooNew).message).toContain(
				`layout ${POSTGRES_LAYOUT_VERSION + 1}, newer than the ${POSTGRES_LAYOUT_VERSION} this code knows`
			)
		})
	)

	it.effect("applies nothing when the gate it follows fails", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				yield* clean
				const model = bare(withReviews)
				const error = yield* Effect.flip(
					testStack().deploy(
						Effect.gen(function* () {
							const gate = yield* Graph.Gate("LibraryGate", { model, domains: { baseline: files.baseline } })
							return yield* schemaOf({ model, gate })
						})
					)
				)
				expect(error).toBeInstanceOf(Deployment.DeployRefused)
				expect((yield* db(readStoreSchema(store))).layout).toBe(0)
			})
		)
	)
})

describePg("#364: names frozen into the stack state", () => {
	it.effect("#364: the store schema is recorded in the stack state as Causalog.StoreSchema", () =>
		Effect.gen(function* () {
			yield* clean
			const stack = testStack()
			yield* stack.deploy(schemaOf())
			const resources = Object.values(stack.state()).flatMap((stages) =>
				Object.values(stages).flatMap((byId) => Object.entries(byId))
			)
			const types = resources.map(([, resource]) => resource.resourceType)
			expect(Object.fromEntries(resources.map(([id, resource]) => [id, resource.resourceType]))).toEqual({
				Events: "Causalog.StoreSchema",
			})
			expect(types.filter((type) => type.startsWith("GraphEventStore."))).toEqual([])
		})
	)
})

describePg("state written under the old resource types", () => {
	it.effect("a deploy over a GraphEventStore.StoreSchema row adopts it as Causalog.StoreSchema, applying nothing", () =>
		Effect.gen(function* () {
			yield* clean
			const stack = testStack()
			yield* stack.deploy(schemaOf())
			retype(stack, "GraphEventStore.StoreSchema")

			expect((yield* stack.deploy(schemaOf())).actions).toEqual({ Events: "noop" })
			expect(typesOf(stack)).toEqual({ Events: "Causalog.StoreSchema" })
			expect((yield* db(readStoreSchema(store))).layout).toBe(POSTGRES_LAYOUT_VERSION)
		})
	)
})

describe("Graph.StoreSchema and the manifest's Secret guard", () => {
	it("refuses a model whose query parameters hold a Redacted, naming the query, as Deployment.manifest does", () => {
		const { Query, Filter } = Model.kit(libraryRegistry)
		const BooksByKey = Query.make("BooksByKey", {
			description: "The books, read with an API key.",
			params: { apiKey: S.Redacted(S.String) },
			sources: () => Filter.tag("BookAdded"),
			fold: (f) => f.count(),
			bound: { events: 1_000 },
		})
		const model = Model.make("Library", { events: libraryRegistry, commands: [], queries: [OpenLoans, BooksByKey], rules: [] })

		expect(() => Graph.StoreSchema("Events", { model, url: "postgres://unused" })).toThrow(/BooksByKey.*apiKey/)
		// The model without that query builds its resource.
		expect(() => Graph.StoreSchema("Events", { model: library(), url: "postgres://unused" })).not.toThrow()
	})
})
