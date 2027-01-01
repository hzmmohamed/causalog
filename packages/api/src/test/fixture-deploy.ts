/**
 * #212's model module with its deploy settings, as `causalog migrate`, `backfill` and `manifest` read one: a model
 * (the default export) and, beside it, `deploy`, the store's options, its declared projectors and the schema of its
 * warm queries. `Tally` counts `Counted` events: `Counts` is kept warm, and the declared projector `tally_counter`
 * records each event it applies and how many times (`times`), so an event applied twice is seen.
 *
 * `changed` is the same model with `Counts`'s fold changed (a sum where it counted): a deploy of it leaves the old
 * generation of `Counts`'s warm tables. It is wrapped, so the module still exports one `Model`.
 *
 * The Postgres packages are not the api package's dependencies on `main` (the command line takes them as optional
 * peers): their types come from their built declarations, and their code from their source, loaded by path.
 */
import { Effect, Schema as S } from "effect"
import { Materialize, Model, Registry } from "causalog"

import type * as ProjectionPostgres from "../../../projection-postgres/dist/index.js"
import type * as Projection from "../../../projection/dist/index.js"
import type { PostgresStoreOptions } from "../../../postgres/dist/index.js"

/** A workspace package's source, by its path from here. */
const source = <T>(path: string): Promise<T> => import(/* @vite-ignore */ new URL(path, import.meta.url).href) as Promise<T>

const { Builder, SqlIntent } = await source<typeof ProjectionPostgres>("../../../projection-postgres/src/index.ts")
const { Ddl, Freshness } = await source<typeof Projection>("../../../projection/src/index.ts")

export const tallyRegistry = Registry.define({
	Tally: {
		Counted: { payload: { n: S.Int }, oneFactPer: ["n"] },
	},
})

const { Query, Filter } = Model.kit(tallyRegistry)

/** How many events were counted, kept warm. */
export const Counts = Query.make("Counts", {
	description: "How many events were counted.",
	params: {},
	sources: () => Filter.tag("Counted"),
	fold: (f) => f.count(),
	bound: { events: 10_000 },
	materialize: Materialize.alwaysWarm(),
})

/** `Counts` with another fold: the sum of the counted numbers. */
const CountsSummed = Query.make("Counts", {
	description: "The sum of the counted numbers.",
	params: {},
	sources: () => Filter.tag("Counted"),
	fold: (f) => f.sum("Counted", "payload.n"),
	bound: { events: 10_000 },
	materialize: Materialize.alwaysWarm(),
})

const tally = Model.make("Tally", { events: tallyRegistry, commands: [], queries: [Counts] })
export default tally

/** The store's table. */
export const tableName = "tally_events"

/** The schema of the declared projector's tables, and its id. */
export const projectorSchema = "tally_projectors"
export const projectorId = "tally_counter"

/** The schema of the warm queries' tables. */
export const warmSchema = "tally_warm"

/** The declared projector: one row per event it applied, `times` the applications. */
export const counter = Builder.Projector.for(tallyRegistry)
	.withId(projectorId)
	.withName("Tally counter")
	.withSchema(projectorSchema)
	.freshness(Freshness.Freshness.NEAR)
	.table("applied", Ddl.ddl`CREATE TABLE applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL, times INTEGER NOT NULL)`)
	.events(["Counted"])
	.on("Counted", (e, ctx) =>
		Effect.succeed([
			SqlIntent.raw(
				ctx.sql`INSERT INTO applied (event_id, n, times) VALUES (${e.id}, ${e.payload.n}, 1)
					ON CONFLICT (event_id) DO UPDATE SET times = applied.times + 1`,
				{ writes: ["applied"] }
			),
		])
	)
	.build()

/** What the deploy commands read beside the model. */
export const deploy: {
	readonly store: PostgresStoreOptions
	readonly projectors: ReadonlyArray<typeof counter>
	readonly warm: { readonly schema: string }
} = {
	store: { tableName },
	projectors: [counter],
	warm: { schema: warmSchema },
}

/** The model once `Counts`'s fold changed. */
export const changed = { model: Model.make("Tally", { events: tallyRegistry, commands: [], queries: [CountsSummed] }) }
