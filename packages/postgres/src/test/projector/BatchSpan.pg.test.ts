/**
 * #201 (T45a, DR-31): a declared projector's committed batch, as a tracer and a logger see it. Runs with
 * `GES_PG_URL` set.
 *
 * The projector writes two tables, a row in each per event. It runs live (`run`) on a shared feed whose take
 * (`maxBatch`) and the projector's batch size are larger than any append, so the events of one append are one
 * batch. Two appends, of 3 events and then of 5, are two committed batches.
 *
 * C3: under a tracer that records every span and a logger that records every line (the minimum level lowered to
 * `All`), each committed batch is one span named `projector.batch` carrying the six `batch.*` attributes, and one
 * log line carrying `batch.events`; no span is named `withWideEvent`. A line is about a batch when it carries a
 * `batch.*` field (in its annotations or as a field of an object logged with it), and is logged under the batch's
 * span or carries the batch's `batch.last_seq` or `batch.events`. Exactly one line per committed batch carries
 * `batch.*` fields, so a second line, inside the span or after it, fails; a line without them (an unrelated
 * warning) does not count. G1: without a tracer or a logger, the same appends leave the same rows as
 * `runUntilCaughtUp` over the same events in a second scratch schema, so the batch's effect does not depend on its
 * logging.
 */
import { sequenceOf } from "../../../../causalog/src/Position.js"
import { Sequenced } from "../../../../causalog/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import {
	Context,
	DateTime,
	Duration,
	Effect,
	Fiber,
	Logger,
	Option,
	References,
	Schema as S,
	Stream,
	Tracer,
} from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../../causalog/src/Registry.js"
import { EventStore, EventStoreReader } from "../../../../causalog/src/EventStore.js"
import { ddl } from "../../../../causalog/src/projector/Ddl.js"
import * as Declaration from "../../../../causalog/src/projector/Declaration.js"
import * as Feed from "../../../../causalog/src/projector/Feed.js"
import { stamp, upsert } from "../../../../causalog/src/projector/Intent.js"
import type { Intent } from "../../../../causalog/src/projector/SqlIntent.js"
import type { HandlerSpec, RuntimeSpec } from "../../../../causalog/src/projector/Runtime.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"

// ============================================================================
// The projector
// ============================================================================

const registry = Registry.define({
	BatchSpan: {
		Noted: { payload: { n: S.Number, text: S.String }, oneFactPer: ["n", "text"] },
	},
})

const TABLES = ["notes", "marks"] as const

const declaration = [
	Declaration.table("notes", ddl`CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)`, { lww: ["row"] }),
	Declaration.table("marks", ddl`CREATE TABLE marks (id TEXT PRIMARY KEY, n INTEGER NOT NULL)`, { lww: ["row"] }),
]

/** Each event writes a row of each table. */
const noted: HandlerSpec["run"] = (e) =>
	Effect.map(
		S.decodeUnknownEffect(S.Struct({ n: S.Number, text: S.String }))(e.payload),
		(p): ReadonlyArray<Intent> => [
			upsert("notes", { id: e.id }, { text: p.text }, stamp(e), { insert: {} }),
			upsert("marks", { id: e.id }, { n: p.n }, stamp(e), { insert: {} }),
		]
	)

/** Larger than any append below, so an append is one batch: the projector's batch size and its take on the feed. */
const BATCH_SIZE = 100
const MAX_BATCH = 100

const spec = (id: string): Omit<RuntimeSpec, "schema"> => ({
	id,
	name: `Batch span ${id}`,
	registry,
	declaration,
	handlers: { Noted: { run: noted } },
	batchSize: BATCH_SIZE,
	idleTick: "50 millis",
})

// ============================================================================
// Events
// ============================================================================

const base = DateTime.makeUnsafe("2026-12-01T00:00:00Z")

/** The appends: a chain of 3 events, then one of 5. */
const APPENDS = [3, 5] as const

/** One append of a chain of `count` events, numbered from `from`; their ids in order. */
const appendChain = (from: number, count: number) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(
			store.append(
				DraftEventChain.concat(
					Arr.map(Arr.range(from, from + count - 1), (n) =>
						DraftEventChain.create(registry).add({
							tag: "Noted",
							payload: { n, text: `note ${n}` },
							backlinks: {},
							occurredAt: DateTime.add(base, { seconds: n }),
						})
					)
				)
			),
			(r) => r.all as ReadonlyArray<string>
		)
	)

const seqOf = (id: string) =>
	Effect.flatMap(EventStoreReader, (store) => Effect.map(store.getById(id), (e) => sequenceOf(e)))

const headOf = Effect.flatMap(Sequenced, (s) => s.head.current)

interface Appended {
	readonly events: number
	readonly firstSeq: number
	readonly lastSeq: number
}

/**
 * Runs the harness's projector live (`run`, on a shared feed over the harness's store, taking at most
 * {@link MAX_BATCH} events) while appending {@link APPENDS}, each once the checkpoint has reached the one before it;
 * stops the run once the checkpoint is at the head. What each append stored.
 */
const runLive = (h: ProjectorTesting.Harness) =>
	Effect.scoped(
		Effect.gen(function* () {
			const run = h.projector.run as Effect.Effect<unknown, unknown, EventStoreReader | Sequenced | SqlClient.SqlClient>
			// The checkpoint stream has one reader at a time: each wait below reads it, then lets it go.
			const reaches = (target: (cp: number) => boolean) =>
				h.projector.checkpointStream.pipe(
					Stream.filter((cp): cp is number => cp !== null && target(cp)),
					Stream.take(1),
					Stream.runDrain,
					Effect.timeout(Duration.seconds(10))
				)
			const feed = yield* h.withStore(
				Feed.make({ pollInterval: "50 millis", settingsFor: () => ({ maxBatch: MAX_BATCH, lingerMs: 0 }) })
			)
			const running = yield* Effect.forkScoped(h.withStore(Effect.provideService(run, Feed.EventFeed, feed)))
			// The tenure has claimed its checkpoint: the run is past its setup.
			yield* reaches(() => true)
			const appended: Array<Appended> = []
			let from = 1
			for (const count of APPENDS) {
				const ids = yield* h.withStore(appendChain(from, count))
				from += count
				const firstSeq = yield* h.withStore(seqOf(ids[0]!))
				const lastSeq = yield* h.withStore(seqOf(ids[ids.length - 1]!))
				appended.push({ events: count, firstSeq, lastSeq })
				yield* reaches((cp) => cp >= lastSeq)
			}
			expect(yield* h.withStore(headOf)).toBe(appended[appended.length - 1]!.lastSeq)
			yield* Fiber.interrupt(running)
			return appended
		})
	)

// ============================================================================
// Recording spans and lines
// ============================================================================

interface Line {
	readonly message: ReadonlyArray<unknown>
	readonly annotations: Readonly<Record<string, unknown>>
	/** The span it was logged under, and that span's ancestors. */
	readonly spans: ReadonlyArray<string>
}

/** Every span `effect` opens, and every line it logs at any level. */
const recorded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const spans: Array<Tracer.NativeSpan> = []
		const lines: Array<Line> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		const logger = Logger.make(({ message, fiber }) => {
			const ids: Array<string> = []
			let span = Context.getOption(fiber.context, Tracer.ParentSpan)
			while (Option.isSome(span)) {
				ids.push(span.value.spanId)
				span = span.value._tag === "Span" ? span.value.parent : Option.none()
			}
			lines.push({
				message: Array.isArray(message) ? message : [message],
				annotations: fiber.getRef(References.CurrentLogAnnotations),
				spans: ids,
			})
		})
		const result = yield* effect.pipe(
			Effect.withTracer(tracer),
			Effect.provide(Logger.layer([logger])),
			Effect.provideService(References.MinimumLogLevel, "All")
		)
		return { result, spans, lines }
	})

/** A field of a line: from its annotations, or from an object logged with it. */
const fieldOf = (line: Line, key: string): unknown =>
	key in line.annotations
		? line.annotations[key]
		: line.message.find(
				(part): part is Record<string, unknown> => typeof part === "object" && part !== null && key in part
			)?.[key]

/** Whether a line carries a `batch.*` field, in its annotations or in an object logged with it. */
const carriesBatchFields = (line: Line): boolean =>
	Object.keys(line.annotations).some((key) => key.startsWith("batch.")) ||
	line.message.some(
		(part) =>
			typeof part === "object" && part !== null && Object.keys(part).some((key) => key.startsWith("batch."))
	)

const attributesOf = (span: Tracer.NativeSpan) => Object.fromEntries(span.attributes)

// ============================================================================
// Tests
// ============================================================================

describePg("#201 a committed batch's span and log line", () => {
	describe("a declared projector run live", () => {
		it.live.fails(
			"#201: a committed batch is on its span and in one log line (DR-31)",
			() =>
				ProjectorTesting.withProjector(spec("batch_span"), (h) =>
					Effect.gen(function* () {
						const { result: appended, spans, lines } = yield* recorded(runLive(h))
						expect(yield* h.rows("notes")).toHaveLength(8)
						expect(yield* h.rows("marks")).toHaveLength(8)

						expect(spans.filter((s) => s.name === "withWideEvent").map((s) => s.name)).toEqual([])
						const batches = spans
							.filter((s) => s.name === "projector.batch")
							.sort((a, b) => Number(a.status.startTime - b.status.startTime))
						expect(batches.map((s) => attributesOf(s)["batch.events"])).toEqual([...APPENDS])
						// One line with batch fields per committed batch: a second one, wherever it is logged, fails.
						const batchLines = lines.filter(carriesBatchFields)
						expect(batchLines.map((line) => fieldOf(line, "batch.events"))).toEqual([...APPENDS])

						for (const [span, batch] of Arr.zip(batches, appended)) {
							const attributes = attributesOf(span)
							expect(attributes).toMatchObject({
								"batch.events": batch.events,
								"batch.first_seq": batch.firstSeq,
								"batch.last_seq": batch.lastSeq,
								"batch.statements": expect.any(Number),
								"batch.rows_touched": expect.any(Number),
								"batch.duration_ms": expect.any(Number),
							})
							expect(attributes["batch.rows_touched"] as number).toBeGreaterThanOrEqual(batch.events)

							const about = batchLines.filter(
								(line) =>
									line.spans.includes(span.spanId) ||
									fieldOf(line, "batch.last_seq") === batch.lastSeq ||
									fieldOf(line, "batch.events") === batch.events
							)
							expect(about.map((line) => fieldOf(line, "batch.events"))).toEqual([batch.events])
						}
					})
				).pipe(Effect.provide(ProjectorTesting.layer)),
			30_000
		)

		it.live(
			"#201: a declared projector's rows do not depend on the batch's logging",
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const store = yield* ProjectorTesting.memoryStore(registry)
						yield* ProjectorTesting.withStore(spec("batch_live"), store, (live) =>
							Effect.gen(function* () {
								yield* runLive(live)
								const head = yield* live.withStore(headOf)
								expect(yield* live.checkpoint).toBe(head)
								yield* ProjectorTesting.withStore(spec("batch_stepped"), store, (stepped) =>
									Effect.gen(function* () {
										expect(yield* stepped.run).toBe(head)
										for (const table of TABLES) {
											const rows = yield* live.rows(table, { orderBy: ["id"] })
											expect(rows).toHaveLength(8)
											expect(rows).toEqual(yield* stepped.rows(table, { orderBy: ["id"] }))
										}
									})
								)
							})
						)
					})
				).pipe(Effect.provide(ProjectorTesting.layer)),
			30_000
		)
	})
})
