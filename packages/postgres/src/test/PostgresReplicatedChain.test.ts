/**
 * SC01: the hub persists a chain in one transaction. `insertReplicatedEvents`
 * stores a 500-event chain with one lock, one parent read, one multi-row
 * insert and one commit; a tracer counts the client spans (each statement,
 * `BEGIN` and `COMMIT` is one) and the transactions among them.
 */
import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Tracer } from "effect"

import { EventStore } from "../../../causalog/src/EventStore.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { SyncInbox } from "../../../causalog/src/SyncPorts.js"
import type { FetchEventResponse } from "../../../causalog/src/SyncPorts.js"
import { Postgres } from "../index.js"
import { stressRegistry } from "../../../causalog/src/test/fixtures.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const TABLE = "replicated_chain_events"

/** A Postgres store on its own table, emptied every time the layer builds. */
const store = Postgres.layer(stressRegistry, { tableName: TABLE }).pipe(
	Layer.provideMerge(TestSqlLayer),
	Layer.tap((context) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql`DELETE FROM ${sql(TABLE)}`
		}).pipe(Effect.provide(context), Effect.orDie)
	)
)

const at = (ms: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + ms)

const remoteEvent = (tag: string, backlinks: Record<string, string>, ms: number): FetchEventResponse => {
	const occurredAt = at(ms)
	const id = toWireEventId(hashEvent({ tag, payload: {}, occurredAt, backlinks }))
	return { id, tag, payload: {}, backlinks, occurredAt, persistedAt: occurredAt } as FetchEventResponse
}

/** An organization, a project and `trips` trips of it: a chain parents first. */
const chainOf = (trips: number): ReadonlyArray<FetchEventResponse> => {
	const org = remoteEvent("Organization", {}, 0)
	const project = remoteEvent("Project", { org: org.id }, 1)
	return [org, project, ...Array.from({ length: trips }, (_, i) => remoteEvent("Trip", { project: project.id }, 2 + i))]
}

/** The client spans `effect` makes, by name. */
const clientSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const spans: Array<string> = []
		const tracer = Tracer.make({
			span(options) {
				if (options.kind === "client") spans.push(options.name)
				return new Tracer.NativeSpan(options)
			},
		})
		yield* Effect.withTracer(effect, tracer)
		return spans
	})

describePg("Postgres insertReplicatedEvents: a chain in one transaction (SC01)", () => {
	it.effect("a 500-event chain: one transaction, lock, parents read, one insert", () =>
		Effect.gen(function* () {
			const chain = chainOf(498)
			const spans = yield* clientSpans((yield* SyncInbox).insertReplicatedEvents(chain))
			expect(spans.filter((name) => /BEGIN/i.test(name)), spans.join(", ")).toHaveLength(1)
			expect(spans.filter((name) => /COMMIT/i.test(name)), spans.join(", ")).toHaveLength(1)
			expect(spans.length, spans.join(", ")).toBe(5)
			const sql = yield* SqlClient.SqlClient
			const [{ n }] = yield* sql<{ n: string }>`SELECT COUNT(*) AS n FROM ${sql(TABLE)}`
			expect(Number(n)).toBe(500)
			const last = yield* (yield* EventStore).getById(chain[499]!.id as never)
			expect([...last.ancestors].sort()).toEqual([chain[0]!.id, chain[1]!.id].sort())
		}).pipe(Effect.provide(store))
	)

	it.effect("a chain whose third event has a missing parent stores none of it", () =>
		Effect.gen(function* () {
			const [org, project, ...trips] = chainOf(3)
			const stray = remoteEvent("Project", { org: org!.id }, 99)
			const orphan = remoteEvent("Trip", { project: stray.id }, 100)
			const error = yield* (yield* SyncInbox)
				.insertReplicatedEvents([org!, project!, orphan, ...trips])
				.pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "MissingCausalParent", id: stray.id })
			const sql = yield* SqlClient.SqlClient
			const [{ n }] = yield* sql<{ n: string }>`SELECT COUNT(*) AS n FROM ${sql(TABLE)}`
			expect(Number(n)).toBe(0)
		}).pipe(Effect.provide(store))
	)
})
