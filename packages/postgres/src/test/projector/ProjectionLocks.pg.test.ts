/**
 * The projector's lock, byte for byte (#199, G1): a session advisory lock on
 * `hashtextextended('projector:' || schema || '.' || id, 0)`, taken by raw SQL
 * on another connection with the key text written out here (never read from
 * `leaseKey`), makes a step of that projector `Busy`, and a lock on another
 * projector's key does not. Moving the lock's expression must not change one
 * byte of it. Runs with `GES_PG_URL` set.
 */
import { Sequenced } from "../../../../causalog/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Effect, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../../causalog/src/Registry.js"
import { EventStore } from "../../../../causalog/src/EventStore.js"
import { ddl } from "../../../../causalog/src/projector/Ddl.js"
import * as Declaration from "../../../../causalog/src/projector/Declaration.js"
import { stamp, upsert } from "../../../../causalog/src/projector/Intent.js"
import type { Intent } from "../../../../causalog/src/projector/SqlIntent.js"
import type { RuntimeSpec } from "../../../../causalog/src/projector/Runtime.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

/** A declared projector of `id`: one row per event. */
const declared = (id: string): Omit<RuntimeSpec, "schema"> => ({
	id,
	name: `Locked ${id}`,
	registry,
	declaration: [
		Declaration.table("counted", ddl`CREATE TABLE counted (id TEXT PRIMARY KEY, n INTEGER NOT NULL)`, {
			lww: ["row"],
		}),
	],
	handlers: {
		Counted: {
			run: (e) =>
				Effect.map(
					S.decodeUnknownEffect(S.Struct({ n: S.Number }))(e.payload),
					(p): ReadonlyArray<Intent> => [upsert("counted", { id: e.id }, { n: p.n }, stamp(e), { insert: {} })]
				),
		},
	},
})

const base = DateTime.makeUnsafe("2026-12-21T00:00:00Z")

const append = (from: number, count: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.concat(
				Arr.map(Arr.range(from, from + count - 1), (n) =>
					DraftEventChain.create(registry).add({
						tag: "Counted",
						payload: { n },
						backlinks: {},
						occurredAt: DateTime.add(base, { seconds: n }),
					})
				)
			)
		)
	)

const headOf = Effect.flatMap(Sequenced, (s) => s.head.current)

/**
 * Holds a session advisory lock on another connection while `body` runs, on
 * the key text as written here: `'projector:' || schema || '.' || id`.
 */
const whileSessionLocked = <A, E, R>(schema: string, id: string, body: Effect.Effect<A, E, R>) =>
	Effect.scoped(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const other = yield* sql.reserve
			yield* other.executeRaw("SELECT pg_advisory_lock(hashtextextended('projector:' || $1 || '.' || $2, 0))", [
				schema,
				id,
			])
			yield* Effect.addFinalizer(() =>
				Effect.ignore(
					other.executeRaw("SELECT pg_advisory_unlock(hashtextextended('projector:' || $1 || '.' || $2, 0))", [
						schema,
						id,
					])
				)
			)
			return yield* body
		})
	)

describePg("projection locks", () => {
	it.live(
		"#199: a session lock on the lease key's text makes a step Busy, byte for byte",
		() =>
			Effect.gen(function* () {
				for (const [id, other] of [
					["alpha", "beta"],
					["orders_v2", "beta"],
				] as const) {
					yield* ProjectorTesting.withProjector(declared(id), (h) =>
						Effect.gen(function* () {
							yield* h.withStore(h.projector.catchUp.setup)
							yield* h.withStore(append(1, 4))
							const step = Effect.flatMap(h.withStore(headOf), (to) =>
								h.withStore(h.projector.catchUp.step({ to, maxEvents: 1_000 }))
							)

							// Its own key, locked: Busy, nothing applied.
							const busy = yield* whileSessionLocked(h.schema, id, step)
							expect([id, busy._tag]).toEqual([id, "Busy"])
							expect(yield* h.rows("counted")).toEqual([])
							expect(yield* h.checkpoint).toBe(0)

							// Unlocked: a step applies every event.
							const after = yield* step
							expect(after).toMatchObject({ _tag: "Advanced", applied: 4, to: yield* h.withStore(headOf) })
							expect(yield* h.rows("counted")).toHaveLength(4)

							// Another projector's key, locked: this one is unaffected.
							yield* h.withStore(append(5, 3))
							const beside = yield* whileSessionLocked(h.schema, other, step)
							expect(beside).toMatchObject({ _tag: "Advanced", applied: 3, to: yield* h.withStore(headOf) })
							expect(yield* h.rows("counted")).toHaveLength(7)
						})
					)
				}
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
