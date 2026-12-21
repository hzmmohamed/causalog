/**
 * #227 (E02): a projector step's round trips. Runs with `GES_PG_URL` set.
 *
 * A tracer counts the client spans of what it wraps, as
 * `PostgresAppendRoundTrips.test.ts` does: every statement, `sql.batch`,
 * `BEGIN`, `COMMIT`, `SAVEPOINT` and its release is one span and one round
 * trip to the server. The store is the harness's in-memory one, so every
 * client span is the projector's own Postgres.
 *
 * The declared projector here writes one wide table per tag, a column per
 * event: an upsert's columns are its signature, and the emitter renders one
 * statement per signature, so `n` events render `n` upsert statements.
 */
import { sequenceOf } from "../../../../causalog/src/Position.js"
import { Sequenced } from "../../../../causalog/src/StoreCapabilities.js"
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Effect, Exit, Option, Schema as S, Tracer } from "effect"
import * as Arr from "effect/Array"
import type { Scope } from "effect"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../../causalog/src/Registry.js"
import { EventStore, EventStoreReader } from "../../../../causalog/src/EventStore.js"
import { RelationalProjector } from "../../../../causalog/src/RelationalProjector.js"
import { DdlText } from "../../../../causalog/src/projector/Ddl.js"
import * as Declaration from "../../../../causalog/src/projector/Declaration.js"
import { stamp, upsert } from "../../../../causalog/src/projector/Intent.js"
import { readRange } from "../../../../causalog/src/projector/ReadRange.js"
import type { HandlerSpec, LaneItem, RuntimeSpec } from "../../../../causalog/src/projector/Runtime.js"
import { ProjectorPoisonError } from "../../../../causalog/src/projector/Runtime.js"
import type { Intent } from "../../../../causalog/src/projector/SqlIntent.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"

// ============================================================================
// The projector
// ============================================================================

/** Columns per wide table: one per event of the largest batch. */
const COLUMNS = 50

/** The value a CHECK constraint of every column refuses. */
const POISON = "poison"

const registry = Registry.define({
	RoundTrips: {
		CellWritten: { payload: { n: S.Number, value: S.String }, oneFactPer: ["n", "value"] },
		NoteWritten: { payload: { n: S.Number, value: S.String }, oneFactPer: ["n", "value"] },
		Logged: { payload: { n: S.Number, lines: S.Number }, oneFactPer: ["n", "lines"] },
	},
})

const columnOf = (n: number) => `c${((n - 1) % COLUMNS) + 1}`

/** A table with a row per event and `COLUMNS` text columns, each refusing {@link POISON}. */
const wideTable = (name: string) =>
	Declaration.table(
		name,
		DdlText(
			`CREATE TABLE ${name} (id TEXT PRIMARY KEY, ${Arr.map(Arr.range(1, COLUMNS), (i) => `c${i} TEXT CHECK (c${i} <> '${POISON}')`).join(", ")})`
		),
		{ lww: ["row"] }
	)

/** Event `n` writes its value to its own row, in column `n`: its own signature, its own statement. */
const writes =
	(table: string): HandlerSpec["run"] =>
	(e) =>
		Effect.map(
			S.decodeUnknownEffect(S.Struct({ n: S.Number, value: S.String }))(e.payload),
			(p): ReadonlyArray<Intent> => [
				upsert(table, { id: e.id }, { [columnOf(p.n)]: p.value }, stamp(e), { insert: {} }),
			]
		)

const spec = (id: string): Omit<RuntimeSpec, "schema"> => ({
	id,
	name: `Round trips ${id}`,
	registry,
	declaration: [wideTable("cells"), wideTable("notes")],
	handlers: {
		CellWritten: { run: writes("cells") },
		NoteWritten: { run: writes("notes") },
	},
})

// ============================================================================
// Events
// ============================================================================

const base = DateTime.makeUnsafe("2026-12-01T00:00:00Z")

const appendAll = (chains: ReadonlyArray<DraftEventChain<typeof registry, {}, {}, any>>) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(store.append(DraftEventChain.concat(chains)), (r) => r.all as ReadonlyArray<string>)
	)

/** `count` events of `tag`, numbered 1 to `count`; the one numbered `poisonAt` writes {@link POISON}. */
const written = (tag: "CellWritten" | "NoteWritten", count: number, poisonAt?: number) =>
	appendAll(
		Arr.map(Arr.range(1, count), (n) =>
			DraftEventChain.create(registry).add({
				tag,
				payload: { n, value: n === poisonAt ? POISON : `v${n}` },
				backlinks: {},
				occurredAt: DateTime.add(base, { seconds: n }),
			})
		)
	)

const headOf = Effect.flatMap(Sequenced, (s) => s.head.current)

/** Every stored item of the projector's tags, in sequence order, as the tenure's lane takes them. */
const laneItems = Effect.gen(function* () {
	const read = yield* readRange({
		after: 0,
		upTo: yield* headOf,
		tags: ["CellWritten", "NoteWritten"],
		limit: 10_000,
	})
	return Arr.map(read.items, (r) => r.item as LaneItem)
})

// ============================================================================
// Counting round trips
// ============================================================================

interface Traced {
	readonly name: string
	readonly kind: Tracer.SpanKind
	/** Under a span named `within` (the span itself included). */
	readonly within: boolean
}

/**
 * The client spans `effect` opens, in order, each saying whether it runs
 * under a span named `within` (an old builder's handler, below).
 */
const traced = <A, E, R>(effect: Effect.Effect<A, E, R>, within = "") =>
	Effect.gen(function* () {
		const spans: Array<Traced> = []
		const inside = new WeakSet<object>()
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				const parent = Option.getOrUndefined(options.parent)
				const under = options.name === within || (parent !== undefined && inside.has(parent))
				if (under) inside.add(span)
				if (options.kind === "client") spans.push({ name: options.name, kind: options.kind, within: under })
				return span
			},
		})
		const exit = yield* Effect.exit(Effect.withTracer(effect, tracer))
		return { exit, spans }
	})

/** The transaction controls by name, and each run of statements between them by its length: `BEGIN, 23 statements, COMMIT`. */
const names = (spans: ReadonlyArray<Traced>) =>
	Arr.reduce(spans, [] as Array<string | number>, (out, s) => {
		const control = /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/.exec(s.name)?.[1]
		if (control !== undefined) out.push(control)
		else if (typeof out[out.length - 1] === "number") out[out.length - 1] = (out[out.length - 1] as number) + 1
		else out.push(1)
		return out
	})
		.map((x) => (typeof x === "number" ? `${x} statement${x === 1 ? "" : "s"}` : x))
		.join(", ")

/**
 * The batch's commit: the spans from the first `BEGIN` to the `COMMIT` after
 * it, inclusive. A commit that opens no `BEGIN` (the whole commit as one
 * `sql.batch`, an implicit transaction) is every span given.
 */
const batchCommit = (spans: ReadonlyArray<Traced>) => {
	const begin = spans.findIndex((s) => /^BEGIN\b/.test(s.name))
	if (begin < 0) return spans
	const commit = spans.findIndex((s, i) => i > begin && /^COMMIT\b/.test(s.name))
	expect(commit, `no COMMIT after the BEGIN in ${names(spans)}`).toBeGreaterThan(begin)
	return spans.slice(begin, commit + 1)
}

/**
 * A tenure of a fresh declared projector processes one batch of `count`
 * `CellWritten` events (`count` upsert statements): the round trips of that
 * batch, from its `BEGIN` to its `COMMIT`.
 */
const tenureBatch = (id: string, count: number) =>
	ProjectorTesting.withProjector(spec(id), (h) =>
		h.withStore(
			Effect.scoped(
				Effect.gen(function* () {
					yield* written("CellWritten", count)
					const items = yield* laneItems
					expect(items).toHaveLength(count)
					const tenure = yield* h.projector.openTenure
					const { exit, spans } = yield* traced(tenure.process(items))
					expect(Exit.isSuccess(exit), String(exit)).toBe(true)
					// The batch committed: every row is there.
					expect(yield* h.rows("cells")).toHaveLength(count)
					// Every client span of the batch's process, or its BEGIN to COMMIT when it opens one.
					return batchCommit(spans)
				})
			)
		)
	)

/** One `catchUp.step` of a fresh declared projector over `count` events (one segment): its round trips. */
const catchUpStep = (id: string, count: number) =>
	ProjectorTesting.withProjector(spec(id), (h) =>
		h.withStore(
			Effect.gen(function* () {
				yield* written("CellWritten", count)
				yield* h.projector.catchUp.setup
				const head = yield* headOf
				const { exit, spans } = yield* traced(h.projector.catchUp.step({ to: head, maxEvents: 1_000 }))
				expect(Exit.isSuccess(exit), String(exit)).toBe(true)
				expect(yield* h.checkpoint).toBe(head)
				expect(yield* h.rows("cells")).toHaveLength(count)
				return spans
			})
		)
	)

// ============================================================================
// The old builder
// ============================================================================

/** The span an old builder's handler runs in, so its statements' round trips are counted apart. */
const HANDLER_SPAN = "test.handler_227"

/** An old builder whose handler writes `lines` statements for each `Logged` event, one per line. */
const buildOld = (id: string) => (schema: string) =>
	RelationalProjector.for(registry)
		.withId(id)
		.withName(`Old ${id}`)
		.withSchema(schema)
		.events(["Logged"])
		.setup((_sql, schemaSql) =>
			Effect.asVoid(
				schemaSql`CREATE TABLE IF NOT EXISTS log_lines_227 (
					event_id TEXT NOT NULL,
					line INTEGER NOT NULL,
					PRIMARY KEY (event_id, line)
				)`
			)
		)
		.handle("Logged", (e, _sql, schemaSql) =>
			Effect.forEach(
				Arr.range(1, e.payload.lines),
				(line) =>
					schemaSql`INSERT INTO log_lines_227 (event_id, line) VALUES (${e.id}, ${line}) ON CONFLICT DO NOTHING`,
				{ discard: true }
			).pipe(Effect.withSpan(HANDLER_SPAN))
		)
		.build()

const logged = (lines: number) =>
	appendAll([
		DraftEventChain.create(registry).add({
			tag: "Logged",
			payload: { n: lines, lines },
			backlinks: {},
			occurredAt: base,
		}),
	])

/**
 * An old builder in `schema` applies one `Logged` event of `lines` lines (its
 * step): the round trips of the handler's statements, and the rows written.
 */
const oldHandlerRoundTrips = (
	built: ReturnType<ReturnType<typeof buildOld>>,
	lines: number
): Effect.Effect<{ readonly handler: number; readonly rows: number }, unknown, SqlClient.SqlClient | Scope.Scope> =>
	Effect.gen(function* () {
		const store = yield* ProjectorTesting.memoryStore(registry)
		return yield* Effect.provide(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* logged(lines)
				yield* built.catchUp.setup
				const head = yield* headOf
				const { exit, spans } = yield* traced(built.catchUp.step({ to: head, maxEvents: 10 }), HANDLER_SPAN)
				expect(Exit.isSuccess(exit), String(exit)).toBe(true)
				const [count] = yield* sql.unsafe<{ n: number }>(
					`SELECT count(*)::int AS n FROM "${built.catchUp.schema}".log_lines_227`
				).withoutTransform
				return { handler: Arr.filter(spans, (s) => s.within).length, rows: count?.n ?? 0 }
			}),
			store
		)
	})

/** An old builder in a scratch schema of its own (not public). */
const inScratch = (id: string, lines: number) =>
	Effect.scoped(
		ProjectorTesting.withScratchSchema(`old_${id}`, (schema) => oldHandlerRoundTrips(buildOld(id)(schema), lines))
	)

/**
 * An old builder in `public`: this test file's own database
 * (`fileDatabase.setup.ts`), so its tables meet no other file's. Its table is
 * dropped and its checkpoint row deleted afterwards.
 */
const inPublic = (id: string, lines: number) =>
	Effect.scoped(oldHandlerRoundTrips(buildOld(id)("public"), lines)).pipe(
		Effect.ensuring(
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				Effect.all([
					sql.unsafe(`DROP TABLE IF EXISTS public.log_lines_227`),
					sql.unsafe(`DELETE FROM public.projection_checkpoints WHERE projection_id = '${id}'`),
				])
			).pipe(Effect.ignore)
		)
	)

// ============================================================================
// The criteria
// ============================================================================

describePg("projector step: round trips (#227)", () => {
	it.effect.fails(
		"#227: a batch of 20 statements commits in at most five round trips, and so does a batch of 50",
		() =>
			Effect.gen(function* () {
				const twenty = yield* tenureBatch("c1_twenty", 20)
				const fifty = yield* tenureBatch("c1_fifty", 50)
				expect(twenty.length, names(twenty)).toBeLessThanOrEqual(5)
				expect(fifty.length, names(fifty)).toBeLessThanOrEqual(5)
				expect(fifty.length, `${names(twenty)}\n${names(fifty)}`).toBe(twenty.length)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.effect.fails(
		"#227: a catch-up step's round trips do not grow with its statements",
		() =>
			Effect.gen(function* () {
				const twenty = yield* catchUpStep("c2_twenty", 20)
				const fifty = yield* catchUpStep("c2_fifty", 50)
				expect(fifty.length, `${names(twenty)}\n${names(fifty)}`).toBe(twenty.length)
				expect(fifty.length, names(fifty)).toBeLessThan(50)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.effect.fails(
		"#227: an old builder's statement in its own schema is one round trip",
		() =>
			Effect.gen(function* () {
				expect(yield* inScratch("c3_three", 3)).toEqual({ handler: 3, rows: 3 })
				expect(yield* inScratch("c3_five", 5)).toEqual({ handler: 5, rows: 5 })
				// In public the handler's client is the plain one: each statement was already one round trip.
				expect(yield* inPublic("c3_public_three", 3)).toEqual({ handler: 3, rows: 3 })
				expect(yield* inPublic("c3_public_five", 5)).toEqual({ handler: 5, rows: 5 })
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.effect(
		"#227: a statement that fails in a batch still names its event",
		() =>
			Effect.gen(function* () {
				const poisoned = (
					id: string,
					tag: "CellWritten" | "NoteWritten",
					table: "cells" | "notes",
					count: number,
					poisonAt: number
				) =>
					ProjectorTesting.withProjector(spec(id), (h) =>
						h.withStore(
							Effect.scoped(
								Effect.gen(function* () {
									const events = yield* written(tag, count, poisonAt)
									const items = yield* laneItems
									expect(items).toHaveLength(count)
									const tenure = yield* h.projector.openTenure
									const error = yield* Effect.flip(tenure.process(items))
									const seqOfId = (id: string) =>
										Effect.map(
											Effect.flatMap(EventStoreReader, (store) => store.getById(id)),
											sequenceOf
										)
									expect(error).toBeInstanceOf(ProjectorPoisonError)
									expect({ seq: (error as ProjectorPoisonError).seq, tag: (error as ProjectorPoisonError).tag }).toEqual({
										seq: yield* seqOfId(events[poisonAt - 1]!),
										tag,
									})
									// The tenure splits a failing batch and commits the halves that succeed:
									// the rows of the events before the poison one are stored, and neither
									// its own nor any row after it is.
									const stored = Arr.map(yield* h.rows(table), (r) => r["id"])
									expect([...stored].sort()).toEqual([...events.slice(0, poisonAt - 1)].sort())
									for (const after of events.slice(poisonAt - 1)) expect(stored).not.toContain(after)
									expect(yield* h.checkpoint).toBe(yield* seqOfId(events[poisonAt - 2]!))
								})
							)
						)
					)
				yield* poisoned("g1_cells", "CellWritten", "cells", 20, 13)
				yield* poisoned("g1_notes", "NoteWritten", "notes", 9, 7)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
