/**
 * SC01: `insertReplicatedEvents` stores a 500-event chain in one transaction;
 * a tracer counts the client spans (each statement, `BEGIN` and `COMMIT` is
 * one) and the transactions among them.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { DateTime, Effect, Layer, Tracer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"

import { EventStore } from "../../../causalog/src/EventStore.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { SyncInbox } from "../../../causalog/src/SyncPorts.js"
import type { FetchEventResponse } from "../../../causalog/src/SyncPorts.js"
import { stressRegistry } from "../../../causalog/src/test/fixtures.js"
import { Sqlite } from "../index.js"

const store = () =>
	Sqlite.layer(stressRegistry).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))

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

describe("SQLite insertReplicatedEvents: a chain in one transaction (SC01)", () => {
	it.effect("a 500-event chain: one transaction, one parents read, one insert", () =>
		Effect.gen(function* () {
			const chain = chainOf(498)
			const spans = yield* clientSpans((yield* SyncInbox).insertReplicatedEvents(chain))
			expect(spans.filter((name) => /BEGIN/i.test(name)), spans.join(", ")).toHaveLength(1)
			expect(spans.filter((name) => /COMMIT/i.test(name)), spans.join(", ")).toHaveLength(1)
			// BEGIN, the parents read, the held read, the counter read and write,
			// one multi-row insert, COMMIT: whatever the chain's length.
			expect(spans.length, spans.join(", ")).toBe(7)
			const sql = yield* SqlClient.SqlClient
			const [{ n }] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM events`
			expect(Number(n)).toBe(500)
			const last = yield* (yield* EventStore).getById(chain[499]!.id as never)
			expect([...last.ancestors].sort()).toEqual([chain[0]!.id, chain[1]!.id].sort())
		}).pipe(Effect.provide(store()))
	)
})
