/**
 * #366 (G3a): the Postgres store names a storage failure by its cause. A server it cannot reach is
 * `StorageUnreachable`, at the layer's build or at the first read (the layers classify their errors too); a
 * statement the database refuses is `StorageRejected`, which no caller retries. Either keeps the driver's error
 * in its cause chain.
 */
import { PgClient } from "@effect/sql-pg"
import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Redacted } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore, EventStoreReader } from "../../../causalog/src/EventStore.js"
import { stressRegistry } from "../../../causalog/src/test/fixtures.js"
import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

/** Every value in `u`'s cause chain: `cause`, `reason` and an `AggregateError`'s `errors`, ten levels deep. */
const causeChain = (u: unknown): ReadonlyArray<unknown> => {
	const seen: Array<unknown> = []
	const walk = (v: unknown, depth: number): void => {
		if (v === null || v === undefined || depth > 10 || seen.includes(v)) return
		seen.push(v)
		if (typeof v !== "object") return
		const o = v as { cause?: unknown; reason?: unknown; errors?: unknown }
		walk(o.cause, depth + 1)
		walk(o.reason, depth + 1)
		if (Array.isArray(o.errors)) for (const e of o.errors) walk(e, depth + 1)
	}
	walk(u, 0)
	return seen
}

/** Whether a value of `u`'s cause chain has the code `code` (a SQLSTATE or a Node socket code). */
const chainHasCode = (u: unknown, code: string): boolean =>
	causeChain(u).some((v) => typeof v === "object" && v !== null && (v as { code?: unknown }).code === code)

/** A server that cannot be reached: port 1 of this machine, where nothing listens. */
const unreachable = PgClient.layer({ url: Redacted.make("postgres://causalog@127.0.0.1:1/none") })

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, minute))

const oneOrg = (minute: number) =>
	DraftEventChain.create(stressRegistry).add("org", {
		tag: "Organization",
		payload: {},
		backlinks: {},
		occurredAt: at(minute),
	})

const ANY_ID = "0000000000000000000000000000000000000000000000000000000000000000"

it.effect.fails(
	"#366: a Postgres store with no server to reach fails as unreachable",
	() =>
		Effect.gen(function* () {
			const whole = yield* Effect.flip(
				Effect.flatMap(EventStore, (store) => store.getById(ANY_ID)).pipe(
					Effect.provide(Postgres.layer(stressRegistry).pipe(Layer.provide(unreachable)))
				)
			)
			expect(whole._tag).toBe("StorageUnreachable")
			expect(chainHasCode(whole, "ECONNREFUSED")).toBe(true)

			const reader = yield* Effect.flip(
				Effect.flatMap(EventStoreReader, (store) => store.getById(ANY_ID)).pipe(
					Effect.provide(Postgres.readerLayer(stressRegistry).pipe(Layer.provide(unreachable)))
				)
			)
			expect(reader._tag).toBe("StorageUnreachable")
			expect(chainHasCode(reader, "ECONNREFUSED")).toBe(true)
		}),
	15_000
)

describePg("Postgres storage failures (#366)", () => {
	it.effect.fails(
		"#366: a statement the database refuses is rejected, not retried",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient

				// A missing relation: the events table dropped under a built store.
				const dropped = yield* Effect.gen(function* () {
					const store = yield* EventStore
					yield* sql`DROP TABLE ${sql("rejected_dropped_events")} CASCADE`
					const append = yield* Effect.flip(store.append(oneOrg(0)))
					const read = yield* Effect.flip(store.getById(ANY_ID))
					return { append, read }
				}).pipe(
					Effect.provide(Postgres.layer(stressRegistry, { tableName: "rejected_dropped_events" }))
				)
				expect(dropped.append._tag).toBe("StorageRejected")
				expect(chainHasCode(dropped.append, "42P01")).toBe(true)
				expect(dropped.read._tag).toBe("StorageRejected")
				expect(chainHasCode(dropped.read, "42P01")).toBe(true)

				// A constraint the database enforces: equal payloads under a unique constraint.
				const duplicate = yield* Effect.gen(function* () {
					const store = yield* EventStore
					yield* sql`ALTER TABLE ${sql("rejected_unique_events")}
						ADD CONSTRAINT rejected_unique_events_payload UNIQUE (payload)`
					yield* store.append(oneOrg(1))
					return yield* Effect.flip(store.append(oneOrg(2)))
				}).pipe(
					Effect.provide(Postgres.layer(stressRegistry, { tableName: "rejected_unique_events" }))
				)
				expect(duplicate._tag).toBe("StorageRejected")
				expect(chainHasCode(duplicate, "23505")).toBe(true)
			}).pipe(Effect.provide(TestSqlLayer)),
		30_000
	)
})
