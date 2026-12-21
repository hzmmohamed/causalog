/**
 * The batch runtime against Postgres (projector runtime plan P0.5), on a toy
 * projector through the SQL harness (P0.6). Runs with `GES_PG_URL` set.
 *
 * The toy: things with two LWW groups, a logged counter with undo, an audit
 * whose handler is `sequential`, a summary kept by `restate`, deletes, and a
 * tag the projector does not subscribe to.
 */
import { sequenceOf } from "../../../../causalog/src/Position.js"
import { Sequenced } from "../../../../causalog/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Cause, Data, DateTime, Duration, Effect, Exit, Fiber, Option, Ref, Schema as S, Stream, SubscriptionRef } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../../causalog/src/Registry.js"
import { EventStore, EventStoreReader } from "../../../../causalog/src/EventStore.js"
import type { EventStoreReaderShape } from "../../../../causalog/src/EventStore.js"
import { ProjectorLeaseLostError } from "../../../../causalog/src/ProjectorLease.js"
import { ddl } from "../../../../causalog/src/projector/Ddl.js"
import * as Declaration from "../../../../causalog/src/projector/Declaration.js"
import { del, delta, stamp, undo, upsert } from "../../../../causalog/src/projector/Intent.js"
import { restate } from "../../../../causalog/src/projector/SqlIntent.js"
import type { Intent } from "../../../../causalog/src/projector/SqlIntent.js"
import type { AnyEvent } from "../../../../causalog/src/projector/Lookup.js"
import type { HandlerSpec, RuntimeSpec, RuntimeStatus } from "../../../../causalog/src/projector/Runtime.js"
import { ProjectorPoisonError } from "../../../../causalog/src/projector/Runtime.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"
import * as Undecodable from "../../../../causalog/src/projector/Undecodable.js"
import { withAncestors } from "../../../../causalog/src/Ancestors.js"
import type { StoredEvent } from "../../../../causalog/src/Event.js"

// ============================================================================
// The toy projector
// ============================================================================

const registry = Registry.define({
	Toy: {
		ThingDefined: { payload: { name: S.String, size: S.Number }, oneFactPer: ["name", "size"] },
		ThingRenamed: { payload: { name: S.String }, backlinks: { thing: "ThingDefined" }, oneFactPer: ["name", "thing"] },
		ThingCounted: { payload: { n: S.Number }, backlinks: { thing: "ThingDefined" }, oneFactPer: ["n", "thing"] },
		CountRetracted: { payload: {}, backlinks: { count: "ThingCounted" }, oneFactPer: ["count"] },
		ThingAudited: { payload: { note: S.String }, backlinks: { thing: "ThingDefined" }, oneFactPer: ["note", "thing"] },
		ThingRemoved: { payload: {}, backlinks: { thing: "ThingDefined" }, oneFactPer: ["thing"] },
		Unrelated: { payload: { x: S.Number }, oneFactPer: ["x"] },
	},
})

const declaration = [
	Declaration.table(
		"things",
		ddl`CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER, created_at TIMESTAMPTZ NOT NULL)`,
		{ lww: ["name", "size"] }
	),
	Declaration.table(
		"thing_counts",
		ddl`CREATE TABLE thing_counts (thing_id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)`,
		{ deltas: { undo: true } }
	),
	Declaration.table(
		"audits",
		ddl`CREATE TABLE audits (id TEXT PRIMARY KEY, thing_id TEXT NOT NULL, seen_name TEXT)`,
		{ lww: ["row"] }
	),
	Declaration.table(
		"thing_summary",
		ddl`CREATE TABLE thing_summary (id TEXT PRIMARY KEY, upper_name TEXT NOT NULL)`,
		{ lww: ["row"] }
	),
]

const backlink = (e: AnyEvent, key: string) => (e.parents as Readonly<Record<string, string>>)[key] ?? ""

const payload =
	<A, I>(schema: S.Codec<A, I>) =>
	(e: AnyEvent) =>
		S.decodeUnknownEffect(schema)(e.payload)

/** Recomputes a thing's summary from its committed row (sees the batch's writes). */
const summarise = (runs: Ref.Ref<number>) => (id: string) =>
	restate("thing_summary", { id }, ({ sql }) =>
		Effect.gen(function* () {
			yield* Ref.update(runs, (n) => n + 1)
			const rows = yield* sql<{ name: string; name_at: Date; name_event: string }>`
				SELECT name, name_at, name_event FROM things WHERE id = ${id}
			`.withoutTransform
			return Arr.map(rows, (row) =>
				upsert(
					"thing_summary",
					{ id },
					{ upper_name: row.name.toUpperCase() },
					{ at: DateTime.makeUnsafe(row.name_at), event: row.name_event },
					{ insert: {} }
				)
			)
		})
	)

const handlers = (runs: Ref.Ref<number>): Readonly<Record<string, HandlerSpec>> => ({
	ThingDefined: {
		run: (e) =>
			Effect.map(
				payload(S.Struct({ name: S.String, size: S.Number }))(e),
				(p): ReadonlyArray<Intent> => [
					upsert("things", { id: e.id }, { name: p.name }, stamp(e), {
						group: "name",
						insert: { created_at: e.occurredAt },
					}),
					upsert("things", { id: e.id }, { size: p.size }, stamp(e), { group: "size" }),
				]
			),
	},
	ThingRenamed: {
		run: (e) =>
			Effect.flatMap(payload(S.Struct({ name: S.String }))(e), (p) =>
				p.name === "poison"
					? Effect.fail(new Error(`poisoned rename ${e.id}`))
					: Effect.succeed<ReadonlyArray<Intent>>([
							upsert("things", { id: backlink(e, "thing") }, { name: p.name }, stamp(e), {
								group: "name",
							}),
							summarise(runs)(backlink(e, "thing")),
						])
			),
	},
	ThingCounted: {
		run: (e) =>
			Effect.map(
				payload(S.Struct({ n: S.Number }))(e),
				(p): ReadonlyArray<Intent> => [
					delta("thing_counts", { thing_id: backlink(e, "thing") }, { n: p.n }, e.id),
				]
			),
	},
	CountRetracted: {
		// The count's thing comes from a lookup of the count event (batched per batch).
		run: (e, ctx) =>
			Effect.map(
				ctx.lookup.event(backlink(e, "count")),
				(count): ReadonlyArray<Intent> => [
					undo("thing_counts", { thing_id: backlink(count, "thing") }, count.id),
				]
			),
	},
	ThingAudited: {
		sequential: true,
		run: (e, ctx) =>
			Effect.map(
				ctx.lookup.row("things", { id: backlink(e, "thing") }),
				(row): ReadonlyArray<Intent> => [
					upsert(
						"audits",
						{ id: e.id },
						{
							thing_id: backlink(e, "thing"),
							seen_name: Option.getOrNull(Option.map(row, (r) => r["name"])),
						},
						stamp(e),
						{ insert: {} }
					),
				]
			),
	},
	ThingRemoved: {
		run: (e) => Effect.succeed([del("things", { id: backlink(e, "thing") }, stamp(e))]),
	},
})

const toy = (
	id: string,
	runs: Ref.Ref<number>,
	options: Partial<RuntimeSpec> = {}
): Omit<RuntimeSpec, "schema"> => ({
	id,
	name: `Toy ${id}`,
	registry,
	declaration,
	handlers: handlers(runs),
	...options,
})

// ============================================================================
// Events
// ============================================================================

const base = DateTime.makeUnsafe("2026-10-01T00:00:00Z")
const at = (seconds: number) => DateTime.add(base, { seconds })

const append = (chains: ReadonlyArray<DraftEventChain<typeof registry, {}, {}, any>>) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(
			store.append(DraftEventChain.concat(chains)),
			(r) => r.all as ReadonlyArray<string>
		)
	)

const define = (i: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingDefined",
		payload: { name: `t${i}`, size: i },
		backlinks: {},
		occurredAt: at(i),
	})

const rename = (thing: string, name: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRenamed",
		payload: { name },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const counted = (thing: string, n: number, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingCounted",
		payload: { n },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const retracted = (count: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "CountRetracted",
		payload: {},
		backlinks: { count: count as never },
		occurredAt: at(t),
	})

const audited = (thing: string, note: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingAudited",
		payload: { note },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const removed = (thing: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRemoved",
		payload: {},
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const unrelated = (x: number) =>
	DraftEventChain.create(registry).add({
		tag: "Unrelated",
		payload: { x },
		backlinks: {},
		occurredAt: at(10_000 + x),
	})

const seqOf = (id: string) =>
	Effect.flatMap(EventStoreReader, (store) =>
		Effect.map(store.getById(id), (e) => sequenceOf(e))
	)

/** A mixed history over 20 things: renames, counts, retractions, audits, removals, noise. */
const mixedHistory = Effect.gen(function* () {
	const things = yield* append(Arr.map(Arr.range(1, 20), define))
	const counts = yield* append(
		Arr.flatMap(things, (thing, i) => [counted(thing, i + 1, 100 + i), counted(thing, 2, 200 + i)])
	)
	yield* append([
		...Arr.map(things, (thing, i) => rename(thing, `r${i}`, 300 + (i % 3))),
		...Arr.map(Arr.take(counts, 10), (count, i) => retracted(count, 400 + i)),
		audited(things[0]!, "first", 500),
		...Arr.map(Arr.take(things, 5), (thing, i) => rename(thing, `late${i}`, 600 + i)),
		removed(things[19]!, 700),
		unrelated(1),
		unrelated(2),
	])
	return { things, counts }
})

const TABLES = ["things", "thing_counts", "thing_counts__applied", "audits", "thing_summary"]

const zeroDiff = (diffs: ReadonlyArray<ProjectorTesting.TableDiff>) =>
	Arr.map(diffs, (d) => [d.table, d.onlyInA, d.onlyInB])

const headOf = Effect.flatMap(Sequenced, (s) => s.head.current)

/** #199: the error a broken subscription fails with (the test's own, not an API). */
class SubscriptionBroke extends Data.TaggedError("SubscriptionBroke")<{ readonly after: number }> {}

/** The reader whose subscriptions deliver their first `deliver` events, then fail with {@link SubscriptionBroke}. */
const breakingAfter = (reader: EventStoreReaderShape, deliver: number): EventStoreReaderShape => ({
	...reader,
	subscribe: ((filter: Parameters<EventStoreReaderShape["subscribe"]>[0], options?: Parameters<EventStoreReaderShape["subscribe"]>[1]) =>
		Effect.map(reader.subscribe(filter, options), (stream) =>
			Stream.concat(Stream.take(stream, deliver), Stream.fail(new SubscriptionBroke({ after: deliver })))
		)) as EventStoreReaderShape["subscribe"],
})

/** The reader and `Sequenced` of a store, recording in `reads` how many events each read returns. */
const countingReads = (reader: EventStoreReaderShape, sequenced: Sequenced["Service"], reads: Array<number>) => {
	const counted = <A, E>(stream: Stream.Stream<A, E>) => {
		const read = reads.push(0) - 1
		return Stream.tap(stream, () => Effect.sync(() => void (reads[read] = reads[read]! + 1)))
	}
	const readRange = sequenced.readRange
	return {
		reader: {
			...reader,
			query: ((...args: Parameters<EventStoreReaderShape["query"]>) =>
				Effect.map((reader.query as (...a: typeof args) => Effect.Effect<Stream.Stream<unknown, unknown>, unknown>)(...args), counted)) as EventStoreReaderShape["query"],
		} satisfies EventStoreReaderShape,
		sequenced: {
			...sequenced,
			...(readRange === undefined
				? {}
				: {
						readRange: (options: Parameters<NonNullable<Sequenced["Service"]["readRange"]>>[0]) =>
							Effect.tap(readRange(options), (r) => Effect.sync(() => void reads.push(r.items.length))),
					}),
		} satisfies Sequenced["Service"],
	}
}

/** Sets an environment variable while `body` runs, and restores it after. */
const withEnv = <A, E, R>(name: string, value: string, body: Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const before = process.env[name]
			process.env[name] = value
			return before
		}),
		() => body,
		(before) =>
			Effect.sync(() => {
				if (before === undefined) delete process.env[name]
				else process.env[name] = before
			})
	)

describePg("runtime: Postgres", () => {
	it.effect("a handler receives the plain event and opts in to its ancestors with withAncestors", () =>
		Effect.gen(function* () {
			const runs = yield* Ref.make(0)
			const seen: Array<AnyEvent> = []
			const audit: HandlerSpec = {
				run: (e) =>
					Effect.gen(function* () {
						seen.push(e)
						const thing = yield* withAncestors(registry, e as StoredEvent<typeof registry, "ThingAudited">)
							.backlinks.thing.fetch
						return [
							upsert(
								"audits",
								{ id: e.id },
								{ thing_id: thing.id, seen_name: thing.payload.name },
								stamp(e),
								{ insert: {} }
							),
						]
					}),
			}
			yield* ProjectorTesting.withProjector(
				toy("plain_events", runs, { handlers: { ...handlers(runs), ThingAudited: audit } }),
				(h) =>
					Effect.gen(function* () {
						const [thing] = yield* h.withStore(append([define(1)]))
						const [audited_] = yield* h.withStore(append([audited(thing!, "look", 2)]))
						yield* h.run
						expect(yield* h.rows("audits")).toMatchObject([{ id: audited_, thing_id: thing, seen_name: "t1" }])
						expect(seen).toHaveLength(1)
						expect(Object.getPrototypeOf(seen[0])).toBe(Object.prototype)
						expect(Object.keys(seen[0]!).sort()).toEqual([
							"ancestors",
							"id",
							"occurredAt",
							"parents",
							"payload",
							"stored",
							"tag",
						])
					})
			)
		}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect(
		"300 events (150 definitions, 150 renames) commit in one transaction, checkpoint at the last",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("one_batch", runs), (h) =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient
						const things = yield* h.withStore(append(Arr.map(Arr.range(1, 150), define)))
						const renames = yield* h.withStore(
							append(Arr.map(things, (thing, i) => rename(thing, `renamed${i}`, 1000 + i)))
						)
						const checkpoint = yield* h.run
						expect(checkpoint).toBe(yield* h.withStore(seqOf(renames[149]!)))
						const [txns] = yield* sql.unsafe<{ n: number; renamed: number }>(
							`SELECT count(DISTINCT xmin::text)::int AS n, count(*) FILTER (WHERE name LIKE 'renamed%')::int AS renamed FROM "${h.schema}".things__rows`
						).withoutTransform
						// xmin is the stored table's: `things` is its row view (T36b).
						expect(txns).toEqual({ n: 1, renamed: 150 })
						// 150 restates of 150 keys: once each.
						expect(yield* Ref.get(runs)).toBe(150)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect(
		"combined batches give the rows of one-event batches; diffSchemas sees a planted row",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* Effect.scoped(
					Effect.gen(function* () {
						const store = yield* ProjectorTesting.memoryStore(registry)
						yield* Effect.provide(mixedHistory, store)
						yield* ProjectorTesting.withStore(toy("batched", runs), store, (batched) =>
							ProjectorTesting.withStore(toy("single", runs, { batchSize: 1 }), store, (single) =>
								Effect.gen(function* () {
									const sql = yield* SqlClient.SqlClient
									yield* batched.run
									yield* single.run
									expect(yield* batched.checkpoint).toBe(yield* single.checkpoint)
									const diff = ProjectorTesting.diffSchemas(batched.schema, single.schema, TABLES, {
										ignore: ["undone_at", "delta"],
									})
									expect(zeroDiff(yield* diff)).toEqual(Arr.map(TABLES, (t) => [t, 0, 0]))
									expect((yield* batched.rows("audits"))[0]?.["seen_name"]).toBe("r0")
									expect(yield* batched.rows("things")).toHaveLength(19)

									yield* sql.unsafe(
										`INSERT INTO "${batched.schema}".thing_summary (id, upper_name, row_at, row_event) VALUES ('planted', 'X', now(), 'e')`
									)
									const planted = yield* diff
									expect(zeroDiff(planted)[4]).toEqual(["thing_summary", 1, 0])
									expect(planted[4]?.samplesA[0]?.["id"]).toBe("planted")
								})
							)
						)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		// 0.5 s serially, up to 4.2 s with the files in parallel (#383): past #427's 1 s line, so not under the 5 s default.
		30_000
	)

	it.effect(
		"a replayed history is idempotent: stamps, causal deletes and the contribution log",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("replay", runs), (h) =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient
						yield* h.withStore(mixedHistory)
						yield* h.run
						const before = yield* Effect.forEach(
							["things", "thing_counts", "audits", "thing_summary"],
							(t) => h.rows(t)
						)
						yield* sql.unsafe(
							`UPDATE "${h.schema}".projection_checkpoints SET last_sequence_number = 0`
						)
						yield* h.run
						const after = yield* Effect.forEach(
							["things", "thing_counts", "audits", "thing_summary"],
							(t) => h.rows(t)
						)
						expect(after).toEqual(before)
						// Counters: 20 things, (i + 1) + 2 each, minus the ten retracted first counts.
						const total = Arr.reduce(before[1]!, 0, (n, r) => n + Number(r["n"]))
						expect(total).toBe(Arr.reduce(Arr.range(6, 20), 0, (n, i) => n + i + 2))
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect(
		"a poison event at position 200 is isolated by bisection: 199 committed, seq 200 reported",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("poison", runs), (h) =>
					Effect.gen(function* () {
						const things = yield* h.withStore(append(Arr.map(Arr.range(1, 150), define)))
						const renames = yield* h.withStore(
							append(
								Arr.map(things, (thing, i) =>
									rename(thing, i === 49 ? "poison" : `renamed${i}`, 1000 + i)
								)
							)
						)
						const error = yield* Effect.flip(h.run)
						const poisonSeq = yield* h.withStore(seqOf(renames[49]!))
						expect(error).toBeInstanceOf(ProjectorPoisonError)
						expect(error instanceof ProjectorPoisonError ? [error.seq, error.tag] : []).toEqual([
							poisonSeq,
							"ThingRenamed",
						])
						expect(yield* h.checkpoint).toBe(poisonSeq - 1)
						const last = yield* h.projector.getLastError
						expect(Option.map(last, (e) => [e.eventSeq, e.eventTag])).toEqual(
							Option.some([poisonSeq, "ThingRenamed"])
						)
						const renamed = (yield* h.rows("things")).filter((r) =>
							String(r["name"]).startsWith("renamed")
						)
						expect(renamed).toHaveLength(49)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect(
		"a sequential handler sees the rows of the events before it; a restate runs once per key",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("sequential", runs), (h) =>
					Effect.gen(function* () {
						const [thing] = yield* h.withStore(append([define(1)]))
						yield* h.withStore(
							append([
								rename(thing!, "B", 10),
								audited(thing!, "after B", 11),
								rename(thing!, "C", 12),
								rename(thing!, "D", 13),
								rename(thing!, "E", 14),
							])
						)
						yield* h.run
						expect(Arr.map(yield* h.rows("audits"), (r) => r["seen_name"])).toEqual(["B"])
						expect(Arr.map(yield* h.rows("things"), (r) => r["name"])).toEqual(["E"])
						expect(Arr.map(yield* h.rows("thing_summary"), (r) => r["upper_name"])).toEqual(["E"])
						// One restate before the audit (B), one for C, D, E together.
						expect(yield* Ref.get(runs)).toBe(2)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect("a stale epoch rolls back the whole batch", () =>
		Effect.gen(function* () {
			const runs = yield* Ref.make(0)
			yield* ProjectorTesting.withProjector(toy("fenced", runs), (h) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const ids = yield* h.withStore(append(Arr.map(Arr.range(1, 10), define)))
					const error = yield* Effect.scoped(
						Effect.gen(function* () {
							const tenure = yield* h.withStore(h.projector.openTenure)
							yield* sql.unsafe(
								`UPDATE "${h.schema}".projection_checkpoints SET owner_epoch = owner_epoch + 1`
							)
							const events = yield* h.withStore(
								Effect.forEach(ids, (id) =>
									Effect.flatMap(EventStoreReader, (store) => store.getById(id))
								)
							)
							return yield* Effect.flip(tenure.process(events))
						})
					)
					expect(error).toBeInstanceOf(ProjectorLeaseLostError)
					expect(yield* h.rows("things")).toEqual([])
					expect(yield* h.checkpoint).toBe(0)
				})
			)
		}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.live(
		"live: the lane drains the subscription, and an idle tick advances past unhandled tags",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("live", runs, { idleTick: "50 millis" }), (h) =>
					Effect.gen(function* () {
						const ids = yield* h.withStore(append(Arr.map(Arr.range(1, 5), define)))
						yield* h.withStore(append(Arr.map(Arr.range(1, 7), unrelated)))
						const head = yield* h.withStore(
							Effect.flatMap(Sequenced, (s) => s.head.current)
						)
						const reached = yield* h.projector.checkpointStream.pipe(
							Stream.filter((cp) => cp !== null && cp >= head),
							Stream.take(1),
							Stream.runHead,
							Effect.timeout(Duration.seconds(15)),
							Effect.raceFirst(
								Effect.flatMap(h.withStore(h.projector.execute), () => Effect.never)
							),
							h.withStore
						)
						expect(Option.getOrNull(reached)).toBe(head)
						expect(yield* h.checkpoint).toBe(head)
						expect(head).toBe((yield* h.withStore(seqOf(ids[4]!))) + 7)
						expect(yield* h.rows("things")).toHaveLength(5)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.effect(
		"ParseErrors are skipped with a checkpoint advance, unhandled tags advance it too",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				const strict: Omit<RuntimeSpec, "schema"> = {
					...toy("parse", runs),
					handlers: {
						...handlers(runs),
						ThingDefined: {
							run: (e) =>
								Effect.map(
									payload(S.Struct({ name: S.String, size: S.Number.check(S.isLessThan(3)) }))(e),
									(p): ReadonlyArray<Intent> => [
										upsert("things", { id: e.id }, { name: p.name }, stamp(e), {
											group: "name",
											insert: { created_at: e.occurredAt },
										}),
									]
								),
						},
					},
				}
				yield* ProjectorTesting.withProjector(strict, (h) =>
					Effect.gen(function* () {
						yield* h.withStore(append(Arr.map(Arr.range(1, 4), define)))
						yield* h.withStore(append([unrelated(1)]))
						const checkpoint = yield* h.run
						expect(checkpoint).toBe(
							yield* h.withStore(Effect.flatMap(Sequenced, (s) => s.head.current))
						)
						expect(
							Arr.map(yield* h.rows("things", { orderBy: ["name"] }), (r) => r["name"])
						).toEqual(["t1", "t2"])
						// Skipped loudly: recorded under their own sequence (reason PAYLOAD).
						expect(
							Arr.map(yield* Undecodable.list(h.schema, "parse"), (r) => [r.tag, r.reason])
						).toEqual([
							["ThingDefined", "PAYLOAD"],
							["ThingDefined", "PAYLOAD"],
						])
						expect((yield* Undecodable.summaryOf(h.projector)).total).toBe(2)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.live.fails(
		"#199: a subscription that fails ends the projector's run with that error",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				for (const [stored, delivered] of [
					[5, 2],
					[9, 4],
				] as const) {
					yield* ProjectorTesting.withProjector(toy(`broken_${stored}`, runs), (h) =>
						Effect.gen(function* () {
							const ids = yield* h.withStore(append(Arr.map(Arr.range(1, stored), define)))
							const lastDelivered = yield* h.withStore(seqOf(ids[delivered - 1]!))
							const reader = yield* h.withStore(Effect.service(EventStoreReader))
							// @ts-expect-error #199: not built yet
							const run = h.projector.run as Effect.Effect<unknown, unknown, EventStoreReader | Sequenced | SqlClient.SqlClient>
							// No EventFeed in context: the projector's own subscription, broken after `delivered` events.
							const exit = yield* run.pipe(
								Effect.provideService(EventStoreReader, breakingAfter(reader, delivered)),
								h.withStore,
								Effect.timeout(Duration.seconds(10)),
								Effect.exit
							)
							expect(Exit.isFailure(exit)).toBe(true)
							const errors = Exit.isFailure(exit)
								? Arr.map(exit.cause.reasons, (r) =>
										Cause.isFailReason(r) ? r.error : Cause.isDieReason(r) ? r.defect : undefined
									)
								: []
							const broke = Arr.filter(errors, (e): e is SubscriptionBroke => e instanceof SubscriptionBroke)
							expect(Arr.map(broke, (e) => e.after)).toContain(delivered)
							expect(yield* h.checkpoint).toBeLessThanOrEqual(lastDelivered)
						})
					)
				}
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.live.fails(
		"#199: the batch size is the spec's or the default, never the environment's",
		() =>
			withEnv(
				"PROJECTOR_BATCH_SIZE",
				"2",
				Effect.gen(function* () {
					const runs = yield* Ref.make(0)
					for (const [batchSize, commits] of [
						[undefined, 1],
						[3, 3],
						[5, 2],
					] as const) {
						const options = batchSize === undefined ? {} : { batchSize }
						yield* ProjectorTesting.withProjector(toy(`batch_${batchSize ?? "default"}`, runs, options), (h) =>
							Effect.gen(function* () {
								yield* h.withStore(append(Arr.map(Arr.range(1, 7), define)))
								const head = yield* h.withStore(headOf)
								// The advances: what the checkpoint stream emits past the tenure's claim (0 on a fresh schema).
								const advances = yield* Effect.forkChild(
									h.projector.checkpointStream.pipe(
										Stream.filter((cp): cp is number => cp !== null && cp > 0),
										Stream.takeUntil((cp) => cp >= head),
										Stream.runCollect
									)
								)
								yield* Effect.yieldNow
								expect(yield* h.run).toBe(head)
								const seen = yield* Effect.timeout(Fiber.join(advances), Duration.seconds(5))
								const advanced = Arr.fromIterable(seen)
								expect({ batchSize, commits: advanced.length, last: advanced.at(-1) }).toEqual({
									batchSize,
									commits,
									last: head,
								})
								expect(yield* h.rows("things")).toHaveLength(7)
							})
						)
					}
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.effect.fails(
		"#199: catching up reads the backlog in batches",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				for (const [batchSize, count] of [
					[10, 25],
					[7, 40],
				] as const) {
					yield* ProjectorTesting.withProjector(toy(`backlog_${batchSize}`, runs, { batchSize }), (h) =>
						Effect.gen(function* () {
							yield* h.withStore(append(Arr.map(Arr.range(1, count), define)))
							const head = yield* h.withStore(headOf)
							const reads: Array<number> = []
							const counting = countingReads(
								yield* h.withStore(Effect.service(EventStoreReader)),
								yield* h.withStore(Effect.service(Sequenced)),
								reads
							)
							const checkpoint = yield* h.projector.runUntilCaughtUp.pipe(
								Effect.provideService(EventStoreReader, counting.reader),
								Effect.provideService(Sequenced, counting.sequenced),
								h.withStore
							)
							expect(checkpoint).toBe(head)
							expect(yield* h.rows("things")).toHaveLength(count)
							expect(reads.length).toBeGreaterThan(0)
							expect(Math.max(...reads)).toBeLessThanOrEqual(batchSize)
						})
					)
				}
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.live.fails(
		"#199: a built projector runs, steps and reports its status",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				// step: catchUp.step lifted onto the projector.
				yield* ProjectorTesting.withProjector(toy("stepped", runs), (h) =>
					Effect.gen(function* () {
						const ids = yield* h.withStore(append(Arr.map(Arr.range(1, 8), define)))
						const head = yield* h.withStore(headOf)
						yield* h.withStore(h.projector.catchUp.setup)
						// @ts-expect-error #199: not built yet
						const step = h.projector.step as typeof h.projector.catchUp.step
						const first = yield* h.withStore(step({ to: head, maxEvents: 3 }))
						expect(first).toMatchObject({ _tag: "Advanced", to: yield* h.withStore(seqOf(ids[2]!)), applied: 3 })
						const second = yield* h.withStore(step({ to: head, maxEvents: 5 }))
						expect(second).toMatchObject({ _tag: "Advanced", to: head })
						expect(yield* h.rows("things")).toHaveLength(8)
					})
				)
				// run: in place of execute, raced against the checkpoint reaching the head.
				yield* ProjectorTesting.withProjector(toy("ran", runs, { idleTick: "50 millis" }), (h) =>
					Effect.gen(function* () {
						yield* h.withStore(append(Arr.map(Arr.range(1, 8), define)))
						const head = yield* h.withStore(headOf)
						// @ts-expect-error #199: not built yet
						const run = h.projector.run as Effect.Effect<unknown, unknown, EventStoreReader | Sequenced | SqlClient.SqlClient>
						const reached = yield* h.projector.checkpointStream.pipe(
							Stream.filter((cp) => cp !== null && cp >= head),
							Stream.take(1),
							Stream.runHead,
							Effect.timeout(Duration.seconds(15)),
							Effect.raceFirst(Effect.flatMap(h.withStore(run), () => Effect.never)),
							h.withStore
						)
						expect(Option.getOrNull(reached)).toBe(head)
						expect(yield* h.checkpoint).toBe(head)
						expect(SubscriptionRef.isSubscriptionRef(h.projector.status)).toBe(true)
						const status: RuntimeStatus = yield* SubscriptionRef.get(h.projector.status)
						expect(["starting", "standby", "setup", "replaying", "live", "stopped", "error"]).toContain(status.phase)
						expect([Option.isOption(status.setup), Option.isOption(status.replayUntil)]).toEqual([true, true])
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
