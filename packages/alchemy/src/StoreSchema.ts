/**
 * `Causalog.StoreSchema`: the store's DDL, owned by the deploy
 * (`docs/architecture/alchemy-integration.md` §3.2). A Resource whose props
 * are the deployment manifest's store fields (`ddlHash`, `layout`, `table`,
 * `syncTable`) and the registry fingerprint, read from
 * `Deployment.manifest(model, { store })`, so a deploy with nothing changed
 * plans nothing. Its reconcile is `Postgres.migrate` from
 * `@causalog/postgres` over the migration connection, from the
 * deploying machine (DR-09: the function first, the resource a thin wrapper);
 * the services then check the layout (`layout: "check"`) or trust it
 * (`Postgres.layerServerless`).
 *
 * A newer layout is refused twice: at plan time, when the deployed props
 * carry a newer layout than this library's (an older library deploying over
 * a newer one), and at apply time, when the database records one. Both fail
 * with `StoreLayoutTooNew`, naming both versions. Deleting the resource keeps
 * the tables: a deploy never drops events.
 *
 * Registered with `ProviderLayer.dual`: `alchemy deploy` applies over `url`;
 * `alchemy dev` (the local provider) applies over `devUrl` when given, else
 * `url` (the dev database, `compose.yaml`'s Postgres for instance). AWS VPC
 * connections come with 0.3.
 *
 * @module
 */
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { Deployment } from "causalog"
import { StoreLayoutTooNew } from "causalog/store"
import { Postgres } from "@causalog/postgres"

import { Provider, ProviderLayer, Resource } from "./internal/alchemy.js"

import type { Model } from "causalog"
import type { Input } from "./internal/alchemy.js"

/**
 * A Postgres connection string, plain or redacted.
 *
 * @since 0.1.0
 * @experimental
 */
export type ConnectionString = string | Redacted.Redacted<string>

/**
 * The props of a {@link StoreSchema}: what is diffed between deploys.
 *
 * @since 0.1.0
 * @experimental
 */
export interface StoreSchemaProps {
	/** The events table (the manifest's `store.table`). */
	readonly table: string
	/** `Postgres.describe(options).ddlHash` (the manifest's `store.ddlHash`). */
	readonly ddlHash: string
	/** The layout this library writes (the manifest's `store.layout`). */
	readonly layout: number
	/** Whether the store keeps its sync-status side table (the manifest's `store.syncTable`). */
	readonly syncTable: boolean
	/** `Registry.fingerprint` of the model's registry (the manifest's `registry.fingerprint`). */
	readonly registry: string
	/** The store options that decide its structure, as the services are built with. */
	readonly options: Postgres.LayoutOptions
	/** The migration connection, from the deploying machine. */
	readonly url: ConnectionString
	/** The database `alchemy dev` applies to; `url` when absent. */
	readonly devUrl?: ConnectionString | undefined
	/** The gate's registry fingerprint, when a gate is given: the schema is applied after the gate passed. */
	readonly gate?: string | undefined
}

/**
 * What a {@link StoreSchema} reports once applied.
 *
 * @since 0.1.0
 * @experimental
 */
export interface StoreSchemaAttributes {
	readonly table: string
	/** The layout the database records after the apply. */
	readonly layout: number
	readonly ddlHash: string
	readonly registry: string
	/** The layout the database was at before the last apply (0: a fresh database). */
	readonly from: number
	/** The numbered steps the last apply ran, as `"<id> <name>"`. */
	readonly applied: ReadonlyArray<string>
}

/**
 * The store schema resource, as a stack holds it (its type, `Causalog.StoreSchema`, is recorded in the stack's state).
 *
 * @since 0.1.0
 * @experimental
 */
export type StoreSchema = Resource<"Causalog.StoreSchema", StoreSchemaProps, StoreSchemaAttributes>

/** The resource itself; {@link StoreSchema} builds its props from a model. */
const StoreSchemaResource = Resource<StoreSchema>("Causalog.StoreSchema")

/**
 * What {@link StoreSchema} takes beside its id.
 *
 * @since 0.1.0
 * @experimental
 */
export interface StoreSchemaOptions {
	readonly model: Model.Model
	/** The migration connection, from the deploying machine (a secret, or another resource's output). */
	readonly url: Input<ConnectionString>
	/** The database `alchemy dev` applies to; `url` when absent. */
	readonly devUrl?: Input<ConnectionString>
	/** The store options that decide its structure, as the services are built with (`tableName`, …). */
	readonly store?: Postgres.LayoutOptions
	/** The model's gate ({@link Gate}): the schema is applied only after it passed. */
	readonly gate?: { readonly fingerprint: Input<string> }
}

/**
 * The store's schema in a stack, under the logical id `id`: the Postgres layout its `store` options decide, applied
 * over `url` from the deploying machine (under `alchemy dev`, over `devUrl` when given), after `gate` passed when one
 * is given.
 *
 * **Example** (Applying the store's layout once the gate passed)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import * as Causalog from "@causalog/alchemy"
 * import { Library } from "./library.js"
 *
 * // Read on the deploying machine: the migration connection of the deployed database.
 * const url = Redacted.make(process.env["DATABASE_URL"] ?? "postgres://postgres@localhost:5432/library")
 *
 * // The stack's body: `Alchemy.Stack("Library", { providers: Causalog.providers(), state }, resources)`.
 * export const resources = Effect.gen(function* () {
 *   const gate = yield* Causalog.Gate("LibraryGate", { model: Library })
 *   // `Postgres.migrate` over `url`, after the gate; the services are built with the same `tableName`.
 *   yield* Causalog.StoreSchema("events", { model: Library, url, store: { tableName: "library_events" }, gate })
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const StoreSchema = (id: string, options: StoreSchemaOptions) => {
	const store = options.store ?? {}
	const manifest = Deployment.manifest(options.model, { store: Postgres.describe(store) })
	return StoreSchemaResource(id, {
		table: manifest.store.table,
		ddlHash: manifest.store.ddlHash,
		layout: manifest.store.layout,
		syncTable: manifest.store.syncTable,
		registry: manifest.registry.fingerprint,
		options: plainOptions(store),
		url: options.url,
		devUrl: options.devUrl,
		gate: options.gate?.fingerprint,
	})
}

/** The structural options as plain data (the props are stored in the stack's state). */
const plainOptions = (store: Postgres.LayoutOptions): Postgres.LayoutOptions => ({
	...(store.tableName === undefined ? {} : { tableName: store.tableName }),
	...(store.schema === undefined ? {} : { schema: store.schema }),
	...(store.payloadIndexes === undefined
		? {}
		: { payloadIndexes: store.payloadIndexes.map(({ tag, field }) => ({ tag, field })) }),
	...(store.syncQueue === undefined ? {} : { syncQueue: store.syncQueue }),
})

const redacted = (url: ConnectionString): Redacted.Redacted<string> =>
	Redacted.isRedacted(url) ? url : Redacted.make(url)

/** The provider of one mode: which connection it applies over. */
const provider = (connection: (props: StoreSchemaProps) => ConnectionString) =>
	Provider.succeed(StoreSchemaResource, {
		// Plan time: deployed props newer than this library's are an older library deploying over a newer one.
		diff: ({ olds, news }) => {
			// `layout` is plain data from the manifest, never another resource's output.
			const known = (news as { readonly layout?: unknown }).layout
			return olds !== undefined && typeof known === "number" && olds.layout > known
				? Effect.fail(new StoreLayoutTooNew({ table: olds.table, recorded: olds.layout, known }))
				: Effect.void
		},
		reconcile: ({ news }) =>
			Postgres.migrate(news.options).pipe(
				Effect.map(
					(applied): StoreSchemaAttributes => ({
						table: applied.table,
						layout: applied.layout,
						ddlHash: news.ddlHash,
						registry: news.registry,
						from: applied.from,
						applied: applied.applied.map((step) => `${step.id} ${step.name}`),
					})
				),
				Effect.provide(PgClient.layer({ url: redacted(connection(news)) })),
				Effect.scoped
			),
		// Retain: a deploy never drops events.
		delete: () => Effect.void,
	})

/**
 * `Causalog.StoreSchema`'s provider: live over `url`, local (`alchemy dev`) over `devUrl ?? url`.
 *
 * **Example** (Applying to a local database under alchemy dev)
 *
 * ```ts
 * import { Redacted } from "effect"
 * import * as Causalog from "@causalog/alchemy"
 * import { Library } from "./library.js"
 *
 * // Its provider, alone, when the stack holds a store schema and no gate (`Causalog.providers()` has both).
 * export const providers = Causalog.StoreSchemaProvider()
 *
 * // `alchemy deploy` applies over `url`, read on the deploying machine; `alchemy dev` over `devUrl`, a local Postgres.
 * export const resources = Causalog.StoreSchema("events", {
 *   model: Library,
 *   url: Redacted.make(process.env["DATABASE_URL"] ?? "postgres://postgres@db.example.com:5432/library"),
 *   devUrl: "postgres://postgres@localhost:5432/library",
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const StoreSchemaProvider = (): Layer.Layer<Provider.Provider<StoreSchema>> =>
	ProviderLayer.dual(StoreSchemaResource, {
		live: () => provider((props) => props.url),
		local: () => provider((props) => props.devUrl ?? props.url),
	}) as Layer.Layer<Provider.Provider<StoreSchema>>
