/**
 * The rule lock (`docs/evaluation/2026-12-10-alchemy-domain-comparison.md`
 * §1.3): a rule cannot be deleted, weakened or silently downgraded.
 *
 * The lock file, its reading and its comparison are the core's
 * `Deployment.Lock`, re-exported here; this module adds {@link check}, which
 * reads and rewrites the file in a `Verify` run.
 *
 * A lock file per model (`Library.lock.json`, say) holds one {@link Entry}
 * per rule: its name, kind, the query it reads (with `forEach` and `param`),
 * its tag-level footprint (`Footprint.of(rule).reads`), its merge class (the
 * `underMerge` declaration and the `classification` under merge) and the source
 * text of its `holds`. {@link compare} fails a run on:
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
 * A rule not in the lock, or a wider footprint, is reported as stale (`⚠`)
 * without failing. Predicates are compared as text, not semantically:
 * Alchemy asks a solver whether the new rule allows a state the locked one
 * refused; that is out of scope here.
 *
 * `UPDATE_VERIFY_LOCK=1` rewrites the lock from the model on purpose. It is
 * refused when `CI` or `ALCHEMY_PHASE` is set (the Alchemy amendment): a
 * lock is changed by a person and reviewed, never by the pipeline that
 * checks it. {@link hash} is the lock's hash, an input of `Causalog.Gate`, and
 * `Deployment.check` compares the file with the model.
 *
 * {@link check} reads and writes the file with `node:fs`, imported when it
 * runs; nothing else here is Node-only ({@link hash} uses Web Crypto).
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect } from "effect"
import { Deployment } from "causalog"

import * as Report from "./Report.js"

import type { Model } from "causalog"
import type * as Replicas from "./Replicas.js"

// ============================================================================
// The lock file and its comparison: the core's `Deployment.Lock`
// ============================================================================

/**
 * One rule, as locked (`Deployment.Lock.Entry`).
 *
 * @since 0.1.0
 * @experimental
 */
export const Entry: typeof Deployment.Lock.Entry = Deployment.Lock.Entry
export type Entry = Deployment.Lock.Entry

/**
 * A model's lock (`Deployment.Lock.LockFile`).
 *
 * @since 0.1.0
 * @experimental
 */
export const LockFile: typeof Deployment.Lock.LockFile = Deployment.Lock.LockFile
export type LockFile = Deployment.Lock.LockFile

/**
 * @since 0.1.0
 * @experimental
 */
export type Problem = Deployment.Lock.Problem
/**
 * @since 0.1.0
 * @experimental
 */
export type Finding = Deployment.Lock.Finding
/**
 * @since 0.1.0
 * @experimental
 */
export type Comparison = Deployment.Lock.Comparison

/**
 * One rule's entry (`Deployment.Lock.entryOf`).
 *
 * **Example** (The entry one rule is locked as)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Lock } from "@causalog/testing/internal"
 * import { OneOpenLoanPerBook } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const entry = yield* Lock.entryOf(OneOpenLoanPerBook, "needsCoordination")
 *   console.log(entry.name, entry.footprint)
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const entryOf: typeof Deployment.Lock.entryOf = Deployment.Lock.entryOf

/**
 * The model's lock as it stands, with each rule's classification from `merge` (`Deployment.Lock.of`).
 *
 * **Example** (Taking the guide model's lock)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Lock } from "@causalog/testing/internal"
 * import { Library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const lock = yield* Lock.of(Library)
 *   console.log(lock.rules.map((rule) => rule.name))
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const of: (model: Model.Model, merge?: Replicas.MergeReport) => Effect.Effect<LockFile> = Deployment.Lock.of

/**
 * The lock as the file's text (`Deployment.Lock.render`).
 *
 * **Example** (The text of a lock file)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Lock } from "@causalog/testing/internal"
 * import { Library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const text = Lock.render(yield* Lock.of(Library))
 *   console.log(text) // what Library.lock.json holds
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const render: (lock: LockFile) => string = Deployment.Lock.render

/**
 * The lock's hash (`Deployment.Lock.hash`).
 *
 * **Example** (The hash a deploy gate takes)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Lock } from "@causalog/testing/internal"
 * import { Library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const hash = yield* Lock.hash(yield* Lock.of(Library))
 *   console.log(hash) // "sha256:..."
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const hash: (lock: LockFile) => Effect.Effect<string> = Deployment.Lock.hash

/**
 * Decodes a lock file's text; throws on JSON or schema errors (`Deployment.Lock.parse`).
 *
 * **Example** (Reading a lock file)
 *
 * ```ts
 * import { readFileSync } from "node:fs"
 * import { Lock } from "@causalog/testing/internal"
 *
 * const locked = Lock.parse(readFileSync("Library.lock.json", "utf8"))
 *
 * console.log(locked.model, locked.rules.length)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const parse: (text: string) => LockFile = Deployment.Lock.parse

/**
 * Compares the locked rules with the rules now (`Deployment.Lock.compare`).
 *
 * **Example** (Finding what a change weakened)
 *
 * ```ts
 * import { Lock } from "@causalog/testing/internal"
 *
 * declare const locked: Lock.LockFile
 * declare const current: Lock.LockFile
 *
 * const { failures, stale } = Lock.compare(locked, current)
 * for (const finding of failures) console.log(finding.rule, finding.detail)
 * console.log(`${stale.length} stale entries`)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const compare: (locked: LockFile, current: LockFile) => Comparison = Deployment.Lock.compare

/**
 * The environment variable that rewrites the lock instead of checking it.
 *
 * @since 0.1.0
 * @experimental
 */
export const UPDATE_ENV = "UPDATE_VERIFY_LOCK"

/**
 * Environment variables under which {@link UPDATE_ENV} is refused: CI, and an Alchemy phase run by CI.
 *
 * @since 0.1.0
 * @experimental
 */
export const REFUSED_UNDER = ["CI", "ALCHEMY_PHASE"] as const

const isSet = (value: string | undefined): boolean => value !== undefined && value !== "" && value !== "0" && value !== "false"

// ============================================================================
// Checking a model against its lock file
// ============================================================================

/**
 * @since 0.1.0
 * @experimental
 */
export interface Options {
	/** The lock file's path. */
	readonly path: string
	/** The environment {@link UPDATE_ENV}, `CI` and `ALCHEMY_PHASE` are read from (default `process.env`). */
	readonly env?: Readonly<Record<string, string | undefined>>
}

/**
 * Why `UPDATE_VERIFY_LOCK` is refused in `env`, or `undefined` when it may rewrite the lock.
 *
 * **Example** (Asking whether the lock may be rewritten)
 *
 * ```ts
 * import { Lock } from "@causalog/testing/internal"
 *
 * const refusal = Lock.updateRefusal(process.env)
 *
 * if (refusal !== undefined) {
 *   console.log(refusal) // "UPDATE_VERIFY_LOCK is refused when CI is set"
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const updateRefusal = (env: Readonly<Record<string, string | undefined>>): string | undefined => {
	const under = REFUSED_UNDER.filter((name) => env[name] !== undefined && env[name] !== "")
	return under.length === 0 ? undefined : `${UPDATE_ENV} is refused when ${under.join(" and ")} ${under.length === 1 ? "is" : "are"} set`
}

/**
 * What {@link check} did, with its report lines.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Outcome {
	readonly path: string
	/** The lock as the model stands now. */
	readonly current: LockFile
	/** The lock the run was checked against (or wrote), if any. */
	readonly locked: LockFile | undefined
	/** {@link hash} of `locked`: the gate's input. */
	readonly hash: string | undefined
	/** Whether this run rewrote the file. */
	readonly written: boolean
	readonly comparison: Comparison | undefined
	/** The report's lines (they go to *Checked*). */
	readonly lines: ReadonlyArray<Report.Line>
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * Checks `model` against the lock file at `options.path`, or, with
 * `UPDATE_VERIFY_LOCK` set and neither `CI` nor `ALCHEMY_PHASE`, rewrites it.
 * `merge` is the run's classification under merge. A missing file, an
 * unreadable one, a refused update or a failing comparison is a failing line.
 *
 * **Example** (Checking the guide's model against its lock)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Lock } from "@causalog/testing/internal"
 * import { Library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const outcome = yield* Lock.check(Library, undefined, { path: "Library.lock.json" })
 *   for (const line of outcome.lines) console.log(line)
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const check = (model: Model.Model, merge: Replicas.MergeReport | undefined, options: Options): Effect.Effect<Outcome> =>
	Effect.gen(function* () {
		const env = options.env ?? globalThis.process?.env ?? {}
		const fs = yield* Effect.promise(() => import("node:fs/promises"))
		const current = yield* of(model, merge)
		const lines: Array<Report.Line> = []
		const base = { path: options.path, current }

		if (isSet(env[UPDATE_ENV])) {
			const refusal = updateRefusal(env)
			if (refusal === undefined) {
				yield* Effect.promise(() => fs.writeFile(options.path, render(current)))
				lines.push(Report.line("⚠", "rule lock", `rewritten (${UPDATE_ENV}): ${plural(current.rules.length, "rule")} in ${options.path}`, { fails: false }))
				return { ...base, locked: current, hash: yield* hash(current), written: true, comparison: undefined, lines } satisfies Outcome
			}
			lines.push(Report.line("✗", "rule lock", `${refusal}; checked against ${options.path} instead`))
		}

		const text = yield* Effect.promise(() =>
			fs.readFile(options.path, "utf8").catch((error: unknown) => {
				if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined
				throw error
			})
		)
		if (text === undefined) {
			lines.push(Report.line("✗", "rule lock", `no lock file at ${options.path}: run once with ${UPDATE_ENV}=1 outside CI`))
			return { ...base, locked: undefined, hash: undefined, written: false, comparison: undefined, lines } satisfies Outcome
		}
		let locked: LockFile
		try {
			locked = parse(text)
		} catch (error) {
			lines.push(Report.line("✗", "rule lock", `${options.path} is not a lock file`, { more: String(error).split("\n") }))
			return { ...base, locked: undefined, hash: undefined, written: false, comparison: undefined, lines } satisfies Outcome
		}
		const comparison = compare(locked, current)
		for (const finding of comparison.failures) lines.push(Report.line("✗", finding.rule, `lock: ${finding.detail}`))
		for (const entry of comparison.stale)
			lines.push(Report.line("⚠", entry.rule, `lock: ${entry.detail} (stale; relock with ${UPDATE_ENV}=1)`, { fails: false }))
		if (comparison.failures.length === 0)
			lines.unshift(Report.line("✓", "rule lock", `${plural(locked.rules.length, "locked rule")} kept (${options.path})`))
		return { ...base, locked, hash: yield* hash(locked), written: false, comparison, lines } satisfies Outcome
	})
