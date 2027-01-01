/**
 * What a model needs deployed, as pure data with stable hashes
 * (`docs/architecture/alchemy-integration.md` §3.1, DR-09): the manifest is the
 * boundary between the core and any deploy tool. It is computed with no
 * service, and a deploy tool diffs two of them, so "nothing changed" plans
 * nothing.
 *
 *     const previous = deployedManifest                  // what is deployed
 *     const next = Deployment.manifest(Company, { store: Postgres.describe(options) })
 *     Deployment.diff(previous, next) // [{ _tag: "QueryChanged", query: "OpenLoans", … }]
 *
 * The manifest carries the registry's fingerprint and description, the
 * store's DDL hash and layout version, and one fingerprint per query. Wake
 * classes, schedules, projector fields, storage classes, units and access are
 * later additions.
 *
 * The deploy gate is here too: {@link check} reports what fails a deploy (a
 * broken rule lock, a domain-lint finding, a registry that cannot read the
 * previous manifest's, a recently seen device it would strand) as tagged
 * findings, and {@link gate} fails with {@link DeployRefused} on any. {@link Lock}
 * is the rule lock they read.
 *
 * A secret never reaches a deployment (the `Secret` guard): `manifest`
 * refuses a query whose parameters hold a `Redacted` (or another value marked
 * a secret).
 *
 * Imported as a namespace: `Deployment.manifest(model, { store })`.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { DateTime, Duration, Option, Schema, SchemaRepresentation } from "effect"

import { hashCanonical } from "./EventHash.js"
import { probeSources } from "./QueryProbe.js"
import { secretsOf } from "./access/Secret.js"
import { describe as describeRegistry, fingerprint as registryFingerprint } from "./Registry.js"

import type { FilterExpr } from "./LineageEventFilter.js"
import type { Model } from "./Model.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { RegistryDescription } from "./Registry.js"

export * as Lock from "./DeploymentLock.js"
export {
	BaselineUnreadable,
	check,
	describeFinding,
	evolutionOf,
	gate,
	DeployRefused,
	LockUnreadable,
	type CheckOptions,
	type DomainLintUnaccepted,
	type Finding,
	type RegistryIncompatible,
	type DevicesStranded,
	type RuleLockBroken,
	type SeenDeviceRegistry,
} from "./DeploymentGate.js"

// ============================================================================
// The manifest
// ============================================================================

/**
 * The store a model is deployed to: its tables' structure, as `Postgres.describe` reports it.
 *
 * @since 0.1.0
 * @public
 */
export const StoreManifest = Schema.Struct({
	/** The events table; every other object's name derives from it. */
	table: Schema.String,
	/** sha256 of the layout, the objects and the payload indexes. */
	ddlHash: Schema.String,
	/** The layout version: the store's last numbered migration step. */
	layout: Schema.Number,
	/** Whether the store keeps the `<table>_sync_status` side table. */
	syncTable: Schema.Boolean,
})
export type StoreManifest = typeof StoreManifest.Type

/**
 * One query the model exposes and the fingerprint of its definition.
 *
 * @since 0.1.0
 * @public
 */
export const QueryManifest = Schema.Struct({
	name: Schema.String,
	/** A hash of the query's name, parameters schema and sources shape ({@link queryFingerprint}). */
	fingerprint: Schema.String,
})
export type QueryManifest = typeof QueryManifest.Type

/** One backlink of a tag, as `Registry.describe` gives it. */
const BacklinkDescription = Schema.Struct({
	targets: Schema.Array(Schema.String),
	union: Schema.Boolean,
	required: Schema.Boolean,
	requiredFrom: Schema.optionalKey(Schema.Number),
})

/** One tag of a registry, as `Registry.describe` gives it. */
const TagDescription = Schema.Struct({
	revision: Schema.Number,
	backlinks: Schema.Record(Schema.String, BacklinkDescription),
	deprecation: Schema.NullOr(Schema.Struct({ supersededBy: Schema.Array(Schema.String) })),
	authoring: Schema.optionalKey(Schema.Literal("device")),
})

/**
 * The manifest's registry: its fingerprint, and its description, which the next deploy's registry must read.
 *
 * @since 0.1.0
 * @public
 */
export const RegistryManifest = Schema.Struct({
	/** `Registry.fingerprint` of the model's registry: independent of registration order. */
	fingerprint: Schema.String,
	/** `Registry.describe` of the model's registry: what `Registry.incompatibilities` compares. */
	description: Schema.Record(Schema.String, TagDescription),
})
export type RegistryManifest = typeof RegistryManifest.Type

/** Each registry description decodes as itself: the schema above must change with `Registry.TagDescription`. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const descriptionMatches: Same<RegistryManifest["description"], RegistryDescription> = true
void descriptionMatches

/**
 * What a model needs deployed. `version` is the version of this shape; a
 * field added later bumps it.
 *
 * @since 0.1.0
 * @public
 */
export const Manifest = Schema.Struct({
	version: Schema.Literal(2),
	/** The model's name. */
	model: Schema.String,
	registry: RegistryManifest,
	store: StoreManifest,
	/** Every query of the model, sorted by name (exposed or not: which ones a client reaches is the `Api`'s). */
	queries: Schema.Array(QueryManifest),
})
export type Manifest = typeof Manifest.Type

/**
 * What `manifest` needs beside the model.
 *
 * @since 0.1.0
 * @public
 */
export interface ManifestOptions {
	/**
	 * The store's structure: `Postgres.describe(options)` from
	 * `@causalog/postgres` with the options the store is made with (any
	 * value with these fields will do).
	 */
	readonly store: {
		readonly table: string
		readonly ddlHash: string
		readonly layout: number
		readonly syncTable: boolean
	}
}

/**
 * The `Secret` guard on a query (`docs/architecture/authentication.md`
 * §3.2; the Alchemy amendment): a query's parameters are what its callers
 * send and what the fold cache hashes into its key (`FoldCache.keyOf`), and a
 * plain hash of a secret is the secret, so a query that takes one is refused.
 * It takes the secret's digest (`Actor.Digest`) instead.
 */
const refuseSecretParams = (query: AnyQuery): void => {
	const found = secretsOf(query.params)
	if (found.length === 0) return
	const fields = found.map((at) => `"${at.path}" (a ${at.kind})`).join(", ")
	throw new Error(
		`Deployment.manifest: query "${query.name}"'s parameters hold a secret at ${fields}; ` +
			`a query takes the secret's digest (Actor.Digest) instead (authentication.md §3.2)`
	)
}

/**
 * The manifest of `model` deployed to `options.store`: pure data, no service.
 * Throws when a query's parameters hold a `Redacted` (or another value marked a secret).
 *
 * **Example** (Computing the manifest a deploy tool compares)
 *
 * ```ts
 * import { Deployment } from "causalog"
 * import { Library } from "./library.js"
 *
 * // The store's structure: `Postgres.describe(options)` gives it; any value with these fields will do.
 * const store = { table: "events", ddlHash: "d41d8c", layout: 1, syncTable: false }
 *
 * const manifest = Deployment.manifest(Library, { store })
 * console.log(manifest.queries.map((query) => query.name))
 * // [ 'EverLoaned', 'LoanReturned', 'LoansOfBook', 'LoansOfMember' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const manifest = (model: Model, options: ManifestOptions): Manifest => {
	for (const query of model.queries) refuseSecretParams(query)
	return manifestOf(model, options)
}

const manifestOf = (model: Model, options: ManifestOptions): Manifest => ({
	version: 2,
	model: model.name,
	registry: { fingerprint: registryFingerprint(model.events), description: describeRegistry(model.events) },
	store: {
		table: options.store.table,
		ddlHash: options.store.ddlHash,
		layout: options.store.layout,
		syncTable: options.store.syncTable,
	},
	queries: model.queries
		.map((query) => ({ name: query.name, fingerprint: queryFingerprint(query) }))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
})

// ============================================================================
// Query fingerprints
// ============================================================================

/** Stands for a value of the filter that came from the parameters. */
const PARAM = "?param"

/** Every scalar in a generated parameter value (a `DateTime` as its ISO string). */
const scalarsOf = (value: unknown, into: Set<unknown>): Set<unknown> => {
	if (DateTime.isDateTime(value)) into.add(DateTime.formatIso(value))
	else if (Array.isArray(value)) for (const item of value) scalarsOf(item, into)
	else if (value !== null && typeof value === "object")
		for (const item of Object.values(value)) scalarsOf(item, into)
	else if (typeof value === "string" || typeof value === "number" || typeof value === "bigint")
		into.add(value)
	return into
}

/**
 * A plain copy of `value` with every scalar that is one of `params` replaced
 * by {@link PARAM}: what is left is what the definition wrote, not what the
 * caller passed.
 */
const abstracted = (value: unknown, params: Set<unknown>): unknown => {
	if (value === undefined) return undefined
	if (DateTime.isDateTime(value)) return abstracted(DateTime.formatIso(value), params)
	if (Array.isArray(value)) return value.map((item) => abstracted(item, params))
	if (value !== null && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, abstracted(item, params)]))
	if (typeof value === "bigint") return params.has(value) ? PARAM : value.toString()
	return params.has(value) ? PARAM : value
}

/** The shape of one filter expression: its tree and leaves, parameter values abstracted. */
const shapeOf = (expr: FilterExpr<AnyRegistry>, params: Set<unknown>): unknown => {
	switch (expr._tag) {
		case "FilterOr":
			return { or: expr.filters.map((f) => shapeOf(f, params)) }
		case "FilterAnd":
			return { and: expr.filters.map((f) => shapeOf(f, params)) }
		case "LineageEventFilter":
			return {
				tag: expr.eventTag,
				predicate: abstracted(expr.payloadPredicate, params),
				// Described under its name before AE03 renamed the field, so fingerprints stay as they were.
				tracesTo: abstracted(expr.lineage, params),
				ids: abstracted(expr.ids, params),
				occurredAt: abstracted(expr.occurredAt, params),
			}
	}
}

/** The canonical description of a parameters schema: Effect's schema representation of its AST. */
const paramsDescription = (query: AnyQuery): unknown => {
	try {
		return SchemaRepresentation.toJson(SchemaRepresentation.toRepresentation(query.params.ast))
	} catch {
		return { unrepresentable: String(query.params.ast) }
	}
}

/**
 * A stable hash of a query's definition: its name, its parameters schema and
 * the shape of its sources, and, for a fold whose logic is data (a reducer, a
 * `list` of selectors; DR-76), the fold.
 *
 * - **Parameters:** Effect's `SchemaRepresentation` of the schema's AST (a
 *   brand is not part of it, so `Id("A")` and `Id("B")` describe alike; the
 *   sources name the tag anyway).
 * - **Sources:** a function of the parameters, so it is probed, as
 *   `Model.make` probes it: called with parameters generated from the schema
 *   by fixed seeds. Each result is described as its tree of `or`, `and` and
 *   leaves (tag, payload predicate, `lineage`, `ids`, `occurredAt` window),
 *   with every value that equals a generated parameter's
 *   scalar replaced by a placeholder, so the description names what the
 *   definition wrote (tags, roles, constants), not the generated values. The
 *   distinct descriptions are sorted. Sources no probe reached hash as `null`.
 *
 * - **Fold** (DR-76): a reducer's spec or a `list`'s selectors, as data
 *   (`fold`), and the payload revision count of every tag the sources read
 *   (`revisions`: a new upcast changes what the fold reads). A fold whose
 *   logic is a function (`list` of a function, `reduce`) and the tag-less
 *   `exists()` and `count()` add neither, so 0.1's fingerprints are unchanged;
 *   a function fold is never kept beyond one process instead.
 *
 * - **Materialisation policy** (Q07): its kind (`Lazy`, `WarmOnActivity`,
 *   `AlwaysWarm`) as `materialize`, when the query has one, so a changed
 *   policy is a visible change; `warmOnActivity`'s idle time is not part of
 *   it. A query with no policy adds nothing, so its fingerprint is unchanged.
 *   A warm policy's freshness requirement, when it was given, is part of it
 *   too (`freshness`, in milliseconds); a policy given none adds nothing, so
 *   its fingerprint is what it was before the option existed.
 *
 * - **Declared projector** (Q08): for a query read from a declared
 *   projector's tables (`Query.declared`), the projector's id and its
 *   declaration (schema, tables, events, version) as `declared`, so a changed
 *   table is a changed query. Its read function is a function, and is not
 *   part of it (DR-76).
 *
 * The value is `hashCanonical` of `{ fingerprint: 2, name, params, sources }`
 * (and `fold`, `revisions`, `declared`, `materialize`, `freshness` when described), where `2` is the
 * version of this description (1 also described each leaf's advisory flag).
 *
 * **Example** (Finding a query's fingerprint in a manifest)
 *
 * ```ts
 * import { Deployment } from "causalog"
 * import { Library, LoansOfBook } from "./library.js"
 *
 * const store = { table: "events", ddlHash: "d41d8c", layout: 1, syncTable: false }
 * const deployed = Deployment.manifest(Library, { store }).queries.find((query) => query.name === "LoansOfBook")
 *
 * console.log(deployed?.fingerprint === Deployment.queryFingerprint(LoansOfBook)) // true
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const queryFingerprint = (query: AnyQuery): string => {
	const sources = Option.match(probeSources(query), {
		onNone: () => null,
		onSome: (probes) => {
			const shapes = new Map<string, unknown>()
			for (const probe of probes) {
				const shape = shapeOf(probe.sources, scalarsOf(probe.params, new Set()))
				shapes.set(JSON.stringify(shape), shape)
			}
			return [...shapes.keys()].sort().map((key) => shapes.get(key))
		},
	})
	const base = { fingerprint: 2, name: query.name, params: paramsDescription(query), sources }
	const fold = foldDescription(query)
	const folded = fold === undefined ? base : { ...base, ...fold }
	// A declared projector's query: the projector's declaration, as data; never its read function (DR-76).
	const described =
		query.declared === undefined
			? folded
			: { ...folded, declared: { projector: query.declared.projector, declaration: query.declared.declaration } }
	// The policy's kind and its freshness requirement when given, not its idle time (which keeps the same table).
	const policy = query.materialize
	if (policy === undefined) return hashCanonical(described)
	const freshness = policy._tag === "Lazy" ? undefined : policy.freshness
	return hashCanonical(
		freshness === undefined
			? { ...described, materialize: policy._tag }
			: { ...described, materialize: policy._tag, freshness: Duration.toMillis(freshness) }
	)
}

/** The fold's part of the description: its spec and the read tags' revisions, for a fold whose logic is data. */
const foldDescription = (query: AnyQuery): { readonly fold: unknown; readonly revisions: unknown } | undefined => {
	const fold = query.fold as { readonly kind: string; readonly spec?: unknown }
	if (fold.spec === undefined || fold.kind === "exists" || fold.kind === "count") return undefined
	const tags = Option.match(probeSources(query), {
		onNone: () => Object.keys(query.registry.events),
		onSome: (probes) => [...new Set(probes.flatMap((probe) => tagsOfExpr(probe.sources)))],
	})
	const revisions = Object.fromEntries(
		[...tags].sort().map((tag) => [tag, query.registry.events[tag]?.revision ?? 0])
	)
	return { fold: fold.spec, revisions }
}

const tagsOfExpr = (expr: FilterExpr<AnyRegistry>): ReadonlyArray<string> =>
	expr._tag === "LineageEventFilter" ? [expr.eventTag] : expr.filters.flatMap(tagsOfExpr)

// ============================================================================
// Diff
// ============================================================================

/**
 * One thing a deploy from manifest `previous` to manifest `next` would change.
 *
 * @since 0.1.0
 * @public
 */
export type Change =
	| { readonly _tag: "RegistryChanged"; readonly from: string; readonly to: string }
	| {
			readonly _tag: "StoreChanged"
			readonly field: keyof StoreManifest
			readonly from: StoreManifest[keyof StoreManifest]
			readonly to: StoreManifest[keyof StoreManifest]
	  }
	| { readonly _tag: "QueryAdded"; readonly query: string; readonly fingerprint: string }
	| { readonly _tag: "QueryRemoved"; readonly query: string; readonly fingerprint: string }
	| { readonly _tag: "QueryChanged"; readonly query: string; readonly from: string; readonly to: string }

const STORE_FIELDS = ["table", "ddlHash", "layout", "syncTable"] as const

/**
 * What a deploy from `previous` (deployed) to `next` (wanted) would change:
 * the registry, then each store field, then the queries by name. Empty when
 * the two describe the same deployment. The model's name is a label and is
 * not compared.
 *
 * **Example** (Planning the deploy that adds two queries)
 *
 * ```ts
 * import { Deployment, Model } from "causalog"
 * import { commands, Library, library, LoanReturned, LoansOfBook } from "./library.js"
 *
 * const store = { table: "events", ddlHash: "d41d8c", layout: 1, syncTable: false }
 * // What is deployed: the model before `LoansOfMember` and `EverLoaned` were written.
 * const before = Model.make("Library", { events: library, commands, queries: [LoansOfBook, LoanReturned] })
 *
 * const changes = Deployment.diff(Deployment.manifest(before, { store }), Deployment.manifest(Library, { store }))
 * console.log(changes.map((change) => change._tag)) // [ 'QueryAdded', 'QueryAdded' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const diff = (previous: Manifest, next: Manifest): ReadonlyArray<Change> => {
	const changes: Array<Change> = []
	if (previous.registry.fingerprint !== next.registry.fingerprint)
		changes.push({ _tag: "RegistryChanged", from: previous.registry.fingerprint, to: next.registry.fingerprint })
	for (const field of STORE_FIELDS)
		if (previous.store[field] !== next.store[field])
			changes.push({ _tag: "StoreChanged", field, from: previous.store[field], to: next.store[field] })
	const before = new Map(previous.queries.map((q) => [q.name, q.fingerprint]))
	const after = new Map(next.queries.map((q) => [q.name, q.fingerprint]))
	for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const from = before.get(name)
		const to = after.get(name)
		if (from === undefined) changes.push({ _tag: "QueryAdded", query: name, fingerprint: to! })
		else if (to === undefined) changes.push({ _tag: "QueryRemoved", query: name, fingerprint: from })
		else if (from !== to) changes.push({ _tag: "QueryChanged", query: name, from, to })
	}
	return changes
}
