/**
 * The rule lock (`Deployment.Lock`): a rule cannot be deleted, weakened or
 * silently downgraded between deploys.
 *
 * A lock file per model (`Library.lock.json`, say) holds one {@link Entry}
 * per rule: its name, kind, the query it reads (with `forEach` and `param`),
 * its tag-level footprint (the tags its query's sources select, and its
 * `forEach` tag), its merge class (the `underMerge` declaration and the
 * `classification` under merge) and the source text of its `holds`.
 * {@link compare} reports:
 *
 * - **a missing rule**: locked, no longer in the model;
 * - **a changed kind**: `always` or `stable` turned into another kind;
 * - **a narrower footprint**: a tag the locked rule read and the rule no
 *   longer reads (a wider footprint only makes the lock stale);
 * - **a changed class**: the `underMerge` declaration, or the classification
 *   under merge (`holds` / `needsCoordination`);
 * - **changed text**: the source of `holds` (whitespace runs collapsed), or
 *   the query, `forEach` or `param` it is checked over.
 *
 * A rule not in the lock, or a wider footprint, is reported as stale without
 * failing. Predicates are compared as text, not semantically.
 *
 * {@link of} reads the model as it stands and needs no service; `Deployment.check`
 * compares it with the lock file, and `@causalog/testing`'s `Lock.check` writes the
 * file. {@link hash} uses Web Crypto.
 *
 * Imported through `Deployment`: `Deployment.Lock.render(yield* Deployment.Lock.of(model))`.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Effect, Option, Schema } from "effect"

import { sourceTags } from "./QueryProbe.js"

import type { Model } from "./Model.js"
import type { AnyRule } from "./Rule.js"

// ============================================================================
// The lock file
// ============================================================================

/** One rule, as locked. */
export const Entry = Schema.Struct({
	name: Schema.String,
	kind: Schema.Literals(["always", "stable", "sometimes"]),
	/** The query the rule is checked over, by name. */
	over: Schema.String,
	forEach: Schema.NullOr(Schema.String),
	param: Schema.NullOr(Schema.String),
	/** The tags the rule reads, sorted; `null` when no parameters reached its sources (it may read anything). */
	footprint: Schema.NullOr(Schema.Array(Schema.String)),
	/** The `underMerge` declaration, if any. */
	underMerge: Schema.NullOr(Schema.Literals(["holds", "needsCoordination"])),
	/** The classification under merge: `null` for a sometimes rule, or when the run did not classify it. */
	classification: Schema.NullOr(Schema.Literals(["holds", "needsCoordination"])),
	/** The source text of `holds`, whitespace runs collapsed to one space. */
	source: Schema.String,
})
export type Entry = typeof Entry.Type

/** A model's lock: its name and one entry per rule, sorted by name. */
export const LockFile = Schema.Struct({
	model: Schema.String,
	rules: Schema.Array(Entry),
})
export type LockFile = typeof LockFile.Type

/** How a rule behaves under merge, as a run of `@causalog/testing`'s `Replicas.classify` found. */
export type MergeClass = "holds" | "needsCoordination"

/** Each rule's classification under merge, by rule name: what `Replicas.classify` reports. */
export interface MergeClassification {
	readonly results: ReadonlyArray<{ readonly rule: string; readonly classification: MergeClass }>
}

const sourceOf = (rule: AnyRule): string => rule.holds.toString().replace(/\s+/g, " ").trim()

/** The tags a rule reads: its query's source tags and its `forEach` tag, sorted; `null` when no probe reached the sources. */
const footprintOf = (rule: AnyRule): ReadonlyArray<string> | null =>
	Option.match(sourceTags(rule.over), {
		onNone: () => null,
		onSome: (sources) => [...new Set([...sources, ...(rule.forEach === undefined ? [] : [rule.forEach as string])])].sort(),
	})

/** One rule's entry, given its classification under merge (if a run made one). */
export const entryOf = (rule: AnyRule, classification: MergeClass | undefined): Effect.Effect<Entry> =>
	Effect.sync(() => ({
		name: rule.name,
		kind: rule.kind,
		over: rule.over.name,
		forEach: rule.forEach ?? null,
		param: rule.param ?? null,
		footprint: footprintOf(rule),
		underMerge: rule.underMerge ?? null,
		classification: classification ?? null,
		source: sourceOf(rule),
	}))

/** The model's lock as it stands, with each rule's classification from `merge` (a run's `Replicas.classify`), when given. */
export const of = (model: Model, merge?: MergeClassification): Effect.Effect<LockFile> =>
	Effect.map(
		Effect.forEach(model.rules, (rule) =>
			entryOf(rule, merge?.results.find((result) => result.rule === rule.name)?.classification)
		),
		(rules) => ({ model: model.name, rules: [...rules].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) })
	)

/** The lock as the file's text: JSON, two-space indented, keys in schema order, with a final newline. */
export const render = (lock: LockFile): string => `${JSON.stringify(Schema.encodeSync(LockFile)(lock), null, 2)}\n`

/** The lock's hash, `sha256:` and the hex digest of {@link render}. */
export const hash = (lock: LockFile): Effect.Effect<string> =>
	Effect.map(
		Effect.promise(() => globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(render(lock)))),
		(digest) => `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
	)

/** Decodes a lock file's text; throws on JSON or schema errors. */
export const parse = (text: string): LockFile => Schema.decodeUnknownSync(LockFile)(JSON.parse(text))

// ============================================================================
// Comparison
// ============================================================================

/** What differs between the locked rule and the rule now. */
export type Problem = "missing" | "kind" | "footprint" | "class" | "text"

/** One way a rule broke its lock. */
export interface Finding {
	readonly rule: string
	readonly problem: Problem
	readonly detail: string
}

/** What {@link compare} found. */
export interface Comparison {
	/** What fails: a missing rule, a changed kind, a narrower footprint, a changed class, changed text. */
	readonly failures: ReadonlyArray<Finding>
	/** What only makes the lock stale: a rule not locked, a wider footprint. */
	readonly stale: ReadonlyArray<{ readonly rule: string; readonly detail: string }>
}

const show = (value: unknown): string => (value === null ? "none" : JSON.stringify(value))

/** Compares the locked rules with the rules now (see the module comment). */
export const compare = (locked: LockFile, current: LockFile): Comparison => {
	const failures: Array<Finding> = []
	const stale: Array<{ readonly rule: string; readonly detail: string }> = []
	const now = new Map(current.rules.map((entry) => [entry.name, entry]))
	for (const was of locked.rules) {
		const is = now.get(was.name)
		const fail = (problem: Problem, detail: string) => failures.push({ rule: was.name, problem, detail })
		if (is === undefined) {
			fail("missing", `locked ${was.kind} rule is missing from the model`)
			continue
		}
		if (is.kind !== was.kind) fail("kind", `kind changed from ${was.kind} to ${is.kind}`)
		if (was.footprint !== null) {
			const reads = is.footprint === null ? undefined : new Set(is.footprint)
			const dropped = reads === undefined ? [] : was.footprint.filter((tag) => !reads.has(tag))
			if (dropped.length > 0) fail("footprint", `footprint narrower: no longer reads ${dropped.join(", ")}`)
		}
		if (is.footprint !== null && (was.footprint === null || is.footprint.some((tag) => !was.footprint!.includes(tag)))) {
			if (was.footprint === null) fail("footprint", `footprint narrower: was unbounded, now ${is.footprint.join(", ")}`)
			else stale.push({ rule: was.name, detail: `footprint wider: now also reads ${is.footprint.filter((tag) => !was.footprint!.includes(tag)).join(", ")}` })
		}
		if (is.underMerge !== was.underMerge)
			fail("class", `underMerge declaration changed from ${show(was.underMerge)} to ${show(is.underMerge)}`)
		if (is.classification !== null && is.classification !== was.classification)
			fail("class", `class under merge changed from ${show(was.classification)} to ${show(is.classification)}`)
		for (const field of ["over", "forEach", "param"] as const)
			if (is[field] !== was[field]) fail("text", `${field} changed from ${show(was[field])} to ${show(is[field])}`)
		if (is.source !== was.source) fail("text", `source changed: was ${was.source}; now ${is.source}`)
	}
	const lockedNames = new Set(locked.rules.map((entry) => entry.name))
	for (const entry of current.rules)
		if (!lockedNames.has(entry.name)) stale.push({ rule: entry.name, detail: `${entry.kind} rule not in the lock` })
	return { failures, stale }
}
