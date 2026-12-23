/**
 * The key-value store's migration runner (`docs/architecture/evolution.md`
 * §4): the SQL stores' contract (`causalog`'s `runMigrations`) over a
 * backing with no transactions.
 *
 * Steps are numbered 1…n, each runs once and is recorded, the runner is
 * re-runnable, and a layout newer than the code is refused
 * (`StoreLayoutTooNew`, naming both versions). What a transaction gives the SQL
 * stores, the order of writes gives here: each step runs in three phases,
 * each recorded in `meta:migration:<n>` once it has finished,
 *
 * 1. **write**: the new keys, beside the old ones; the old layout is untouched
 *    and stays what the store reads (phase `written`);
 * 2. **switch**: `meta:layout` becomes n, the one write that changes which
 *    layout the store reads (phase `switched`);
 * 3. **clean up**: the old keys go, or the old fields (phase `done`).
 *
 * A crash at any point leaves a readable store: before the switch, the old
 * layout whole and the new keys half written (the write phase runs again,
 * whole, on restart); after it, the new layout whole and old keys left over
 * (the clean-up runs again on restart, until the step is recorded `done`).
 * Every phase must therefore be re-runnable, and the write phase must not
 * disturb what the old layout reads. Migrations run in place under pending
 * events: nothing is sent or drained first, and no event's id changes.
 *
 * The runner runs when the store opens, before its index is built and before
 * it listens, so no other write of this instance interleaves. Two instances
 * opening one backing at once is the caller's to prevent, as appending from
 * two is.
 */
import { backingFailureOf } from "causalog/store/authoring"
import { StoredRowUndecodable, type StorageFailure } from "causalog"
import { StoreLayoutTooNew } from "causalog/store"
import { DateTime, Effect } from "effect"

import { keysFor } from "./Layout.js"
import type { Keys } from "./Layout.js"
import type { ListenableKeyValueStore } from "./ListenableKeyValueStore.js"

/** The last phase of a step that finished. */
export type KvMigrationPhase = "written" | "switched" | "done"

/** One numbered step of the key-value layout. Both phases are re-runnable. */
export interface KvMigrationStep {
	/** 1, 2, 3, … in order; the layout version once it has switched. */
	readonly id: number
	readonly name: string
	/** Writes the new keys beside the old ones; the old layout must stay readable. */
	readonly write: (kv: ListenableKeyValueStore, keys: Keys) => void
	/** Removes what only the old layout read. */
	readonly cleanUp: (kv: ListenableKeyValueStore, keys: Keys) => void
}

/** What one run of the runner did. */
export interface KvMigrationRun {
	/** The steps this run worked on (any phase), in order; empty when the store was current. */
	readonly applied: ReadonlyArray<{ readonly id: number; readonly name: string }>
	/** The layout version the store is at now. */
	readonly version: number
}

/** `meta:migration:<n>`'s value, as JSON. */
interface StepRecord {
	readonly name: string
	readonly phase: KvMigrationPhase
	/** ISO time the phase finished. */
	readonly at: string
}

/** What a backing call threw, as a storage failure (the backing's own tag passes through). */
const storageError = (cause: unknown, what: string) =>
	backingFailureOf(cause, `key-value store: ${what} failed`)

/**
 * Layout 1 → 2: the sync flag leaves the event record for a `synced:<id>`
 * mark (`Layout.ts`), so recording an outcome writes a few bytes instead of
 * rewriting the record. Write: a mark for each record flagged synced. Clean
 * up: each flagged record rewritten without the flag. Ids, sequence numbers
 * and every other field are kept as stored.
 */
const syncMarks: KvMigrationStep = {
	id: 2,
	name: "sync marks under their own prefix",
	write: (kv, keys) => {
		for (const key of kv.keys(keys.eventPrefix)) {
			const raw = kv.get(key)
			if (raw === undefined) continue
			const record = JSON.parse(raw) as { synced?: unknown }
			if (record.synced === true) kv.set(keys.synced(key.slice(keys.eventPrefix.length)), "1")
		}
	},
	cleanUp: (kv, keys) => {
		for (const key of kv.keys(keys.eventPrefix)) {
			const raw = kv.get(key)
			if (raw === undefined) continue
			const record = JSON.parse(raw) as Record<string, unknown>
			if (!("synced" in record)) continue
			const { synced: _synced, ...rest } = record
			kv.set(key, JSON.stringify(rest))
		}
	},
}

/** Layout 1: what the store wrote before this runner, `meta:layout`, `meta:instance` and `event:` records. */
const initial: KvMigrationStep = { id: 1, name: "event records", write: () => {}, cleanUp: () => {} }

/**
 * Layout 2 → 3: refused and quarantined events get `verdict:<id>` marks and
 * the store a `meta:hubToken` (`Layout.ts`). Nothing to write or clean
 * up: no store recorded either before. The step exists so a build that does
 * not know the marks refuses the store (`StoreLayoutTooNew`) instead of
 * offering refused events again.
 */
const syncVerdicts: KvMigrationStep = { id: 3, name: "sync verdict marks", write: () => {}, cleanUp: () => {} }

/**
 * Layout 3 → 4: the alias table (`Layout.ts`): one
 * `meta:rewrite:<n>` record per history rewrite swapped in, with its aliases.
 * Nothing to write or clean up: no store held one before. The step exists so
 * a build that does not know rewrites refuses the store instead of answering
 * a rewritten id as not found.
 */
const rewriteRecords: KvMigrationStep = { id: 4, name: "rewrite records", write: () => {}, cleanUp: () => {} }

/**
 * Layout 4 → 5: a `synced:` mark carries the hub sequence of the event's
 * acknowledgement, and the store a `meta:backupWatermark` (`Layout.ts`).
 * Nothing to write or clean up: a mark written before (`1`) names no hub
 * sequence, so its event stays until a restore offers it again. The step
 * exists so a build that does not know the watermark refuses the store
 * (`StoreLayoutTooNew`) instead of deleting events above it.
 */
const backupWatermark: KvMigrationStep = { id: 5, name: "backup-safe watermark", write: () => {}, cleanUp: () => {} }

/** The key-value store's steps; the last one's number is `KV_LAYOUT_VERSION` (`Layout.ts`). */
export const kvMigrationSteps: ReadonlyArray<KvMigrationStep> = [initial, syncMarks, syncVerdicts, rewriteRecords, backupWatermark]

/**
 * Brings the store under `prefix` to the newest layout `steps` know: refuses a
 * newer recorded layout, finishes a step interrupted after its switch, then
 * runs each later step's three phases. A store with no layout yet (a new one)
 * is recorded at the newest layout with no step run. Running it again does
 * nothing.
 */
export const runKvMigrations = (
	kv: ListenableKeyValueStore,
	prefix: string,
	steps: ReadonlyArray<KvMigrationStep> = kvMigrationSteps
): Effect.Effect<KvMigrationRun, StorageFailure | StoredRowUndecodable | StoreLayoutTooNew> =>
	Effect.gen(function* () {
		steps.forEach((step, i) => {
			if (step.id !== i + 1)
				throw new Error(`migration steps must be numbered 1…n without gaps; step ${i + 1} is ${step.id}`)
		})
		const keys = keysFor(prefix)
		const known = steps.length === 0 ? 0 : steps[steps.length - 1]!.id
		const call = <A>(what: string, f: () => A) => Effect.try({ try: f, catch: (cause) => storageError(cause, what) })

		const raw = yield* call("reading the layout", () => kv.get(keys.layout))
		if (raw === undefined) {
			yield* call("writing the layout", () => kv.set(keys.layout, String(known)))
			return { applied: [], version: known }
		}
		let recorded = Number(raw)
		if (!Number.isInteger(recorded))
			return yield* new StoredRowUndecodable({ row: keys.layout, detail: `the layout "${raw}" is not a number` })
		if (recorded > known) return yield* new StoreLayoutTooNew({ table: prefix, recorded, known })

		const phaseOf = (step: KvMigrationStep) =>
			call(`reading migration ${step.id}`, () => {
				const held = kv.get(keys.migration(step.id))
				return held === undefined ? undefined : (JSON.parse(held) as StepRecord).phase
			})
		const record = (step: KvMigrationStep, phase: KvMigrationPhase) =>
			Effect.flatMap(DateTime.now, (now) =>
				call(`recording migration ${step.id}`, () =>
					kv.set(
						keys.migration(step.id),
						JSON.stringify({ name: step.name, phase, at: DateTime.formatIso(now) } satisfies StepRecord)
					)
				)
			)

		const applied: Array<{ readonly id: number; readonly name: string }> = []
		for (const step of steps) {
			if (step.id <= recorded) {
				// Switched already: only its clean-up can be left. No record: the
				// step predates the runner (layout 1), which records every step it runs.
				const phase = yield* phaseOf(step)
				if (phase === undefined || phase === "done") continue
			} else {
				yield* Effect.logInfo(`causalog kv migrate: ${keys.layout} step ${step.id} ${step.name}`)
				yield* call(`migration ${step.id}: writing`, () => step.write(kv, keys))
				yield* record(step, "written")
				yield* call(`migration ${step.id}: switching the layout`, () => kv.set(keys.layout, String(step.id)))
				recorded = step.id
				yield* record(step, "switched")
			}
			yield* call(`migration ${step.id}: cleaning up`, () => step.cleanUp(kv, keys))
			yield* record(step, "done")
			applied.push({ id: step.id, name: step.name })
		}
		return { applied, version: recorded }
	}).pipe(Effect.withSpan("causalog.kv.migrate"))
