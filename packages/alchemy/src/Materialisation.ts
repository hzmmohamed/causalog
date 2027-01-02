/**
 * `Causalog.Materialisation`: the deploy step that fills a warm query's tables (or a declared projector's) to the
 * store's head before the deploy returns (`docs/architecture/alchemy-integration.md` §3.2). Its reconcile is
 * `Backfill.run` of `@causalog/projection-hosting` (DR-09: the function first, the resource a thin wrapper), run on
 * the deploying machine over `url`, or in slices on a function inside the database's network (`runOn`).
 *
 * The props are plain data: the query's name and fingerprint, the schema and the connection string (stored as a
 * `Redacted`). A fold is code, so the constructor hands the query, the model or the projector to the provider inside
 * the deploying process, by the resource's logical id and fingerprint; the stack's state never holds them.
 *
 * @module
 */
import { PgClient } from "@effect/sql-pg"
import { Cause, Clock, Data, Duration, Effect, Layer, Option, Redacted, Schema as S } from "effect"
import { Deployment } from "causalog"
import { hashDdl } from "causalog/internal"
import { Postgres } from "@causalog/postgres"
import { Checkpoint, Warm } from "@causalog/projection-postgres"
import type { CatchUp } from "@causalog/projection-postgres"
import { Backfill, Drain } from "@causalog/projection-hosting"

import { Output, Provider, ProviderLayer, Resource } from "./internal/alchemy.js"

import type { Model, Registry } from "causalog"
import type { Input } from "./internal/alchemy.js"
import type { ConnectionString } from "./StoreSchema.js"

// ============================================================================
// What the deploy and the function say to each other (runOn)
// ============================================================================

/**
 * A slice of a fill, as the deploy asks a function for one ({@link MaterialisationRunOn}): fill `query`'s tables
 * for at most `slice` milliseconds, then answer where its unit is.
 *
 * @since 0.1.0
 * @experimental
 */
export interface BackfillSlice {
	readonly _tag: "BackfillSlice"
	/** The warm query's name, or the declared projector's id. */
	readonly query: string
	/** The query's fingerprint as the deploy has it; the function refuses a slice whose fingerprint differs from its own. */
	readonly fingerprint: string
	/** How long this call may take, in milliseconds. */
	readonly slice: number
}

/**
 * What a function answers a {@link BackfillSlice}: where the unit is, or why it refused the slice.
 *
 * @since 0.1.0
 * @experimental
 */
export type BackfillAnswer =
	| {
			readonly _tag: "BackfillProgress"
			/** The unit's id: the projector's. */
			readonly unit: string
			/** The last event its tables include. */
			readonly checkpoint: number
			/** The store's head when the slice started. */
			readonly head: number
	  }
	| {
			readonly _tag: "BackfillRefused"
			readonly query: string
			/** Why: the function's model does not hold the query, or its fingerprint differs (both named). */
			readonly message: string
	  }

/** The answer read back from whatever the runner returned (a decoded JSON payload, or the handler's own value). */
const BackfillAnswerSchema = S.Union([
	S.Struct({ _tag: S.Literal("BackfillProgress"), unit: S.String, checkpoint: S.Number, head: S.Number }),
	S.Struct({ _tag: S.Literal("BackfillRefused"), query: S.String, message: S.String }),
])
const decodeAnswer = S.decodeUnknownEffect(BackfillAnswerSchema)

/**
 * Where a {@link Materialisation}'s fill runs, when the deploying machine cannot reach the database (a database in a
 * VPC's private subnets): a function inside its network, asked for one slice at a time.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MaterialisationRunOn {
	/**
	 * Calls the function with one slice request and answers what it answered: a {@link BackfillAnswer}, as a value or
	 * as the JSON the function returned, decoded. A failure, or an answer that is not one, is retried; the third in a
	 * row fails the deploy with its cause.
	 */
	readonly invoke: (request: BackfillSlice) => Effect.Effect<unknown, unknown>
	/**
	 * How long one call may take: within the function's own timeout (at most 15 minutes on Lambda), which should
	 * leave it a few seconds more. The function stops its fill a margin before it.
	 */
	readonly slice: Duration.Input
}

// ============================================================================
// The resource
// ============================================================================

/**
 * The props of a {@link Materialisation}: what is diffed between deploys, all plain data.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MaterialisationProps {
	/** A warm query (`alwaysWarm`), or a declared projector. */
	readonly kind: "warm" | "declared"
	/** The warm query's name, or the declared projector's id. */
	readonly query: string
	/**
	 * The warm query's `Deployment.queryFingerprint`, or a hash of the declared projector's id, schema, version and
	 * declaration: a change plans an update, whose apply fills the new tables (or replays the projector).
	 */
	readonly fingerprint: string
	/** The unit the fill steps: the warm query's projector id (`warm_` and its table), or the declared projector's. */
	readonly unit: string
	/** The schema of the unit's tables and checkpoint. */
	readonly schema: string
	/** The store's structural options, as the services are built with (`tableName`, `schema`). */
	readonly store: Postgres.LayoutOptions
	/** The connection the fill runs over, from the deploying machine; none with `runOn`. */
	readonly url?: Redacted.Redacted<string>
	/** Where the fill runs: on the deploying machine, or on a function (`runOn`), which alone reaches the database. */
	readonly filledOn: "deploy" | "function"
}

/**
 * What a {@link Materialisation} reports once applied.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MaterialisationAttributes {
	/** The warm query's name, or the declared projector's id. */
	readonly query: string
	readonly fingerprint: string
	/** The store's head the fill reached: the unit's checkpoint when the apply returned. */
	readonly head: number
	readonly kind: "warm" | "declared"
	/** The unit's id and schema. */
	readonly unit: string
	readonly schema: string
	/** The previous generation of a warm query, kept until the next change (a rollback finds it filled). */
	readonly previous?: { readonly unit: string; readonly schema: string }
}

/**
 * The materialisation resource, as a stack holds it (its type, `Causalog.Materialisation`, is recorded in the stack's
 * state).
 *
 * @since 0.1.0
 * @experimental
 */
export type Materialisation = Resource<"Causalog.Materialisation", MaterialisationProps, MaterialisationAttributes>

const MaterialisationResource = Resource<Materialisation>("Causalog.Materialisation")

/**
 * A declared projector as {@link Materialisation} fills it: the one `Projector.for(registry)…build()` of
 * `@causalog/projection-postgres` returns.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MaterialisedProjector {
	readonly id: string
	readonly schema: string
	readonly version: number
	readonly declarationItems: ReadonlyArray<{ readonly _tag: string; readonly name?: string; readonly ddl?: string }>
	readonly spec: { readonly registry: Registry.Any }
	readonly catchUp: CatchUp.CatchUpUnit<string>
}

/** What both forms of {@link MaterialisationOptions} take. */
interface CommonOptions {
	/**
	 * The connection the fill runs over, from the deploying machine (a secret, or another resource's output).
	 * Required unless `runOn` is given; with it, the function reaches the database through its own binding.
	 */
	readonly url?: Input<ConnectionString>
	/** The store's structural options, as the services are built with (`tableName`, `schema`). */
	readonly store?: Postgres.LayoutOptions
	/** How long the apply waits for the fill: 30 minutes unless given. A fill cut off stops; the next deploy goes on. */
	readonly timeout?: Duration.Input
	/** Fill on a function inside the database's network, in slices, instead of over `url`. */
	readonly runOn?: MaterialisationRunOn
}

/**
 * What {@link Materialisation} takes beside its id: a warm query of the model, kept in `schema`, or a declared
 * projector.
 *
 * @since 0.1.0
 * @experimental
 */
export type MaterialisationOptions =
	| (CommonOptions & {
			/** The model that holds `query`, as the services are built with. */
			readonly model: Model.Model
			/** A `Materialize.alwaysWarm()` query of `model` whose fold has a warm table. */
			readonly query: Model.Model["queries"][number]
			/** The schema of the warm tables, as `Warm.layer`'s and `Warm.projectors`'. */
			readonly schema: string
	  })
	| (CommonOptions & {
			/** A declared projector: filled to the head, and replayed when its `.version` changes. */
			readonly projector: MaterialisedProjector
	  })

/** What the provider needs that is code: reached by the resource's logical id and its props, in this process. */
interface Code {
	readonly registry: Registry.Any
	readonly unit: { readonly catchUp: CatchUp.CatchUpUnit<string> }
	readonly timeout: Duration.Duration
	readonly runOn?: { readonly invoke: MaterialisationRunOn["invoke"]; readonly slice: Duration.Duration }
}

const code = new Map<string, Code>()
const codeKey = (id: string, props: { readonly schema: string; readonly fingerprint: string }) =>
	`${id}\u0000${props.schema}\u0000${props.fingerprint}`

/** A declared projector's fingerprint: its id, schema, version and declaration (the deploy's and the function's). @internal */
export const projectorFingerprint = (projector: MaterialisedProjector): string =>
	hashDdl([
		projector.id,
		projector.schema,
		`version ${projector.version}`,
		...projector.declarationItems.map((item) => `${item._tag} ${item.name ?? ""} ${item.ddl ?? ""}`),
	])

const asRedacted = (url: ConnectionString): Redacted.Redacted<string> =>
	Redacted.isRedacted(url) ? url : Redacted.make(url)

/** `url` as a `Redacted`, when it is another resource's output too. */
const redactedInput = (url: Input<ConnectionString>): Input<Redacted.Redacted<string>> =>
	Output.isOutput(url)
		? (Output.map(url as Output.Output<ConnectionString>, asRedacted) as Input<Redacted.Redacted<string>>)
		: asRedacted(url as ConnectionString)

/**
 * A warm query's tables (or a declared projector's) in a stack, under the logical id `id`, filled to the store's
 * head before the deploy returns: `Backfill.run` over `url` from the deploying machine, or in slices on a function
 * with `runOn`. The apply reports each unit's progress as a note (`<query>: <checkpoint> of <head> events`) and
 * its attributes name the query, its fingerprint and the head it reached.
 *
 * - A deploy with nothing changed plans nothing. A changed fold (another fingerprint, so another generation of
 *   tables) plans an update, whose apply fills the new tables; a declared projector's `.version` bump replays it.
 * - A warm query keeps its previous generation's tables, so a rollback finds them filled, and drops the one before
 *   (`Warm.drop`) once the new one is filled. Removing the resource drops both generations it holds. A declared
 *   projector's tables are the application's, and are kept.
 * - A fill that runs out of `timeout` (30 minutes unless given) fails with `MaterialisationIncomplete`, naming
 *   the query, its checkpoint and the head, and keeps what it committed: the next deploy goes on from there, and no
 *   event is applied twice.
 * - With `runOn`, the deploy asks the function for one slice at a time (`CausalogAws.serveBackfill` of
 *   `@causalog/alchemy/Aws` answers them) until the unit is at the head; no `url` is needed. A failed slice is
 *   retried, and the third failure in a row fails the apply with its cause. An interrupted deploy starts no further
 *   slice.
 *
 * The query, model or projector stay in the deploying process: the stack's state holds only their names, the
 * fingerprint, the schema and the connection string as a `Redacted` (which Alchemy's state store writes in the
 * clear unless it encrypts its state). Fails with a defect when `query` is not a `Materialize.alwaysWarm()` query of
 * `model` with a warm table.
 *
 * **Example** (Filling a warm query before the deploy returns)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { Materialize, Model } from "causalog"
 * import * as Causalog from "@causalog/alchemy"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm(),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * // Read on the deploying machine: the connection of the deployed database.
 * const url = Redacted.make(process.env["DATABASE_URL"] ?? "postgres://postgres@localhost:5432/library")
 *
 * // In the stack's body, after the store's schema: the warm tables in "warm", filled to the head.
 * export const resources = Effect.gen(function* () {
 *   yield* Causalog.StoreSchema("events", { model: Catalogue, url })
 *   const filled = yield* Causalog.Materialisation("CatalogueSize", {
 *     model: Catalogue,
 *     query: CatalogueSize,
 *     schema: "warm",
 *     url,
 *   })
 *   return { head: filled.head }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const Materialisation = (id: string, options: MaterialisationOptions) =>
	Effect.suspend(() => {
		const timeout = Duration.fromInputUnsafe(options.timeout ?? "30 minutes")
		const runOn =
			options.runOn === undefined
				? {}
				: { runOn: { invoke: options.runOn.invoke, slice: Duration.fromInputUnsafe(options.runOn.slice) } }
		const store = plainOptions(options.store ?? {})
		if (options.url === undefined && options.runOn === undefined)
			return Effect.die(new Error(`Causalog.Materialisation("${id}"): give it a url, or runOn`))
		const url = options.url === undefined ? {} : { url: redactedInput(options.url) }
		if ("projector" in options) {
			const projector = options.projector
			const props = {
				kind: "declared" as const,
				query: projector.id,
				fingerprint: projectorFingerprint(projector),
				unit: projector.catchUp.id,
				schema: projector.schema,
				store,
				filledOn: options.runOn === undefined ? ("deploy" as const) : ("function" as const),
			}
			code.set(codeKey(id, props), { registry: projector.spec.registry, unit: projector, timeout, ...runOn })
			return MaterialisationResource(id, { ...props, ...url })
		}
		const { model, query, schema } = options
		const unit = Warm.projectors(model, { schema }).find((p) => p.query === query.name)
		if (unit === undefined)
			return Effect.die(
				new Error(
					`Causalog.Materialisation("${id}"): ${query.name} is not an alwaysWarm query of ${model.name} with a warm table`
				)
			)
		const props = {
			kind: "warm" as const,
			query: query.name,
			fingerprint: Deployment.queryFingerprint(query),
			unit: unit.catchUp.id,
			schema,
			store,
			filledOn: options.runOn === undefined ? ("deploy" as const) : ("function" as const),
		}
		code.set(codeKey(id, props), { registry: model.events, unit, timeout, ...runOn })
		return MaterialisationResource(id, { ...props, ...url })
	})

/** The structural options as plain data (the props are stored in the stack's state). */
const plainOptions = (store: Postgres.LayoutOptions): Postgres.LayoutOptions => ({
	...(store.tableName === undefined ? {} : { tableName: store.tableName }),
	...(store.schema === undefined ? {} : { schema: store.schema }),
})

// ============================================================================
// The error
// ============================================================================

/**
 * A {@link Materialisation}'s fill did not reach the head (`_tag: "MaterialisationIncomplete"`): the apply ran out of
 * its timeout, a handler failed, or with `runOn` the function refused the slice or failed three times in a row
 * (`cause`). What it committed stays, and the next deploy goes on from `checkpoint`. The deploy fails with it; it is
 * matched by its tag.
 */
class MaterialisationIncomplete extends Data.TaggedError("MaterialisationIncomplete")<{
	/** The warm query's name, or the declared projector's id. */
	readonly query: string
	/**
	 * The unit's checkpoint when the fill stopped; absent when it is not known (with `runOn`, until a slice answered,
	 * since the deploying machine cannot read it).
	 */
	readonly checkpoint?: number
	/** The head it was filling to; absent when it is not known. */
	readonly head?: number
	/** What stopped it. */
	readonly reason: string
	readonly cause?: unknown
}> {
	override get message() {
		const at =
			this.checkpoint === undefined || this.head === undefined
				? "its checkpoint and the head unknown"
				: `at ${this.checkpoint} of ${this.head}`
		return `${this.query} was not filled before the deploy returned (${at}): ${this.reason}; the next deploy goes on from there`
	}
}

// ============================================================================
// The provider
// ============================================================================

/** A unit's checkpoint as it stands (0 with none). */
const checkpointOf = (schema: string, unit: string) =>
	Checkpoint.readCheckpointState(schema, unit).pipe(
		Effect.map(Option.match({ onNone: () => 0, onSome: (state) => state.checkpoint })),
		Effect.orElseSucceed(() => 0)
	)

type Note = (note: string) => Effect.Effect<void>

/** Notes `progress`: the first, each at the head, and otherwise at most one a second. */
const noter = (query: string, note: Note) => {
	let last: number | undefined
	return (checkpoint: number, head: number) =>
		Effect.flatMap(Clock.currentTimeMillis, (now) => {
			if (last !== undefined && checkpoint < head && now - last < 1_000) return Effect.void
			last = now
			return note(`${query}: ${checkpoint} of ${head} events`)
		})
}

/** The fill on the deploying machine: `Backfill.run` of the one unit, within the timeout. */
const fillHere = (props: MaterialisationProps, code: Code, connection: Redacted.Redacted<string>, note: Note) => {
	const noted = noter(props.query, note)
	return Effect.gen(function* () {
		const report = yield* Backfill.run([code.unit], {
			budget: code.timeout,
			concurrency: 1,
			onProgress: ({ checkpoint, head }) => noted(checkpoint, head),
		}).pipe(
			Effect.catchTag("UnitIncomplete", (incomplete: Drain.UnitIncomplete) =>
				Effect.flatMap(
					incomplete.checkpoint === undefined ? checkpointOf(props.schema, props.unit) : Effect.succeed(incomplete.checkpoint),
					(checkpoint) =>
						Effect.fail(
							new MaterialisationIncomplete({
								query: props.query,
								checkpoint,
								...(incomplete.head === undefined ? {} : { head: incomplete.head }),
								reason: incomplete.message,
								cause: incomplete,
							})
						)
				)
			)
		)
		return report.head
	}).pipe(
		Effect.provide(
			Postgres.layerServerless(code.registry, props.store).pipe(
				Layer.provideMerge(PgClient.layer({ url: connection, maxConnections: 2 }))
			)
		),
		Effect.scoped
	)
}

/** How many failed slices in a row fail the apply. */
const SLICE_ATTEMPTS = 3

/** The fill on a function: one slice at a time until the unit is at the head, within the timeout. */
const fillThere = (props: MaterialisationProps, code: Code, runOn: NonNullable<Code["runOn"]>, note: Note) =>
	Effect.gen(function* () {
		const noted = noter(props.query, note)
		const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(code.timeout)
		const sliceMillis = Duration.toMillis(runOn.slice)
		// Unknown until a slice answers: the deploying machine cannot read the unit's checkpoint.
		let reached: { readonly checkpoint: number; readonly head: number } | undefined
		let failures = 0
		let cause: unknown = undefined
		const incomplete = (reason: string, why?: unknown) =>
			new MaterialisationIncomplete({
				query: props.query,
				...reached,
				reason: reached === undefined ? `${reason} before any slice answered` : reason,
				...(why === undefined ? {} : { cause: why }),
			})
		while (true) {
			const left = deadline - (yield* Clock.currentTimeMillis)
			if (left <= 0) return yield* incomplete(`the fill ran out of its ${Duration.format(code.timeout)}`)
			const request: BackfillSlice = {
				_tag: "BackfillSlice",
				query: props.query,
				fingerprint: props.fingerprint,
				slice: Math.min(sliceMillis, left),
			}
			const answered = yield* Effect.exit(Effect.flatMap(Effect.suspend(() => runOn.invoke(request)), decodeAnswer))
			if (answered._tag === "Failure") {
				if (Cause.hasInterruptsOnly(answered.cause)) return yield* Effect.interrupt
				cause = Cause.squash(answered.cause)
			} else if (answered.value._tag === "BackfillRefused") {
				return yield* incomplete(`the function refused the slice: ${answered.value.message}`)
			} else {
				const progress = answered.value
				// The first answer is news; after it, a slice must move the checkpoint.
				const advanced = reached === undefined || progress.checkpoint > reached.checkpoint
				const checkpoint = Math.max(reached?.checkpoint ?? 0, progress.checkpoint)
				const head = progress.head
				reached = { checkpoint, head }
				yield* noted(checkpoint, head)
				if (checkpoint >= head) return head
				if (advanced) {
					failures = 0
					continue
				}
				cause = new Error(`a slice of ${request.slice} ms made no progress (at ${checkpoint} of ${head})`)
			}
			failures++
			if (failures >= SLICE_ATTEMPTS)
				return yield* incomplete(`${SLICE_ATTEMPTS} slices in a row failed`, cause)
			yield* Effect.logWarning(`Causalog.Materialisation: a slice of ${props.query} failed; retrying`).pipe(
				Effect.annotateLogs({ query: props.query, failures })
			)
		}
	})

/** Drops a warm generation's tables, checkpoint and setup record (`Warm.drop`); gone already, nothing. */
const dropGeneration = (generation: { readonly unit: string; readonly schema: string }) =>
	Warm.drop({ projector: generation.unit, tables: [] }, { schema: generation.schema })

/** The connection of props filled on the deploying machine (the constructor refuses one with neither url nor runOn). */
const connection = (props: MaterialisationProps): Redacted.Redacted<string> => {
	if (props.url === undefined) throw new Error(`Causalog.Materialisation: ${props.query} has no url`)
	return props.url
}

/** The provider. */
const provider = () =>
	Provider.succeed(MaterialisationResource, {
		reconcile: ({ id, news, output, session }) =>
			Effect.gen(function* () {
				const found = code.get(codeKey(id, news))
				if (found === undefined)
					return yield* new MaterialisationIncomplete({
						query: news.query,
						reason:
							"its query is not in this process: construct Causalog.Materialisation in the stack's program, in the process that deploys it",
					})
				const note: Note = (message) => session.note(message)
				const head =
					found.runOn === undefined
						? yield* fillHere(news, found, connection(news), note)
						: yield* fillThere(news, found, found.runOn, note)
				const current = { unit: news.unit, schema: news.schema }
				const same = (g: { readonly unit: string; readonly schema: string } | undefined) =>
					g !== undefined && g.unit === current.unit && g.schema === current.schema
				// Keep the generation this deploy replaces, drop the one before it (Q-6); only a warm query's.
				let previous: { readonly unit: string; readonly schema: string } | undefined
				if (news.kind === "warm" && output !== undefined && output.kind === "warm") {
					const held = [{ unit: output.unit, schema: output.schema }, ...(output.previous === undefined ? [] : [output.previous])]
					previous = held.find((g) => !same(g))
					const dropped = held.filter((g) => !same(g) && g !== previous)
					if (dropped.length > 0 && news.filledOn === "deploy")
						yield* Effect.forEach(dropped, dropGeneration, { discard: true }).pipe(
							Effect.provide(PgClient.layer({ url: connection(news), maxConnections: 1 })),
							Effect.scoped
						)
				}
				return {
					query: news.query,
					fingerprint: news.fingerprint,
					head,
					kind: news.kind,
					unit: news.unit,
					schema: news.schema,
					...(previous === undefined ? {} : { previous }),
				} satisfies MaterialisationAttributes
			}),
		// A warm query's generations go with it; a declared projector's tables are the application's, and stay.
		delete: ({ olds, output }) =>
			output === undefined || output.kind !== "warm" || olds.filledOn !== "deploy"
				? Effect.void
				: Effect.forEach(
						[{ unit: output.unit, schema: output.schema }, ...(output.previous === undefined ? [] : [output.previous])],
						dropGeneration,
						{ discard: true }
					).pipe(Effect.provide(PgClient.layer({ url: connection(olds), maxConnections: 1 })), Effect.scoped),
	})

/**
 * `Causalog.Materialisation`'s provider, for `alchemy deploy` and `alchemy dev` alike.
 *
 * **Example** (Its provider, alone)
 *
 * ```ts
 * import * as Causalog from "@causalog/alchemy"
 *
 * // When the stack holds materialisations and nothing else of causalog (`Causalog.providers()` has every provider).
 * export const providers = Causalog.MaterialisationProvider()
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const MaterialisationProvider = (): Layer.Layer<Provider.Provider<Materialisation>> =>
	ProviderLayer.dual(MaterialisationResource, {
		live: provider,
		local: provider,
	}) as Layer.Layer<Provider.Provider<Materialisation>>
