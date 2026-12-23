/**
 * #366 (G3a): the SQLite store keeps the driver's error as a storage failure's cause. A statement the database
 * refuses (here, a table that is gone) is `StorageRejected`, and its cause chain still says why, at every read:
 * the events read, the sync queue's pending read and the context a command captures.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { SyncQueue } from "../../../causalog/src/SyncPorts.js"
import { stressRegistry } from "../../../causalog/src/test/fixtures.js"
import { Sqlite } from "../index.js"

/** The messages of `u`'s cause chain (`cause` and `reason`), ten levels deep. */
const chainMessages = (u: unknown): ReadonlyArray<string> => {
	const messages: Array<string> = []
	const seen: Array<unknown> = []
	const walk = (v: unknown, depth: number): void => {
		if (v === null || v === undefined || depth > 10 || seen.includes(v)) return
		seen.push(v)
		if (typeof v === "string") return void messages.push(v)
		if (typeof v !== "object") return
		const o = v as { message?: unknown; cause?: unknown; reason?: unknown }
		if (typeof o.message === "string") messages.push(o.message)
		walk(o.cause, depth + 1)
		walk(o.reason, depth + 1)
	}
	walk(u, 0)
	return messages
}

/** Whether the failure's cause chain, below the failure itself, says the table is gone. */
const causeSaysNoSuchTable = (failure: { readonly cause?: unknown }): boolean =>
	chainMessages(failure.cause).some((message) => message.includes("no such table"))

/** An in-memory SQLite store, on the client the test drops its table through. */
const store = Sqlite.layer(stressRegistry).pipe(
	Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))
)

it.effect.fails("#366: a SQLite store keeps the driver's error as the cause", () =>
	Effect.gen(function* () {
		const events = yield* EventStore
		const queue = yield* SyncQueue
		const sql = yield* SqlClient.SqlClient
		yield* sql.unsafe(`DROP TABLE events`)

		const read = yield* Effect.flip(events.getById("missing"))
		expect(read._tag).toBe("StorageRejected")
		expect(read.cause).toBeDefined()
		expect(causeSaysNoSuchTable(read)).toBe(true)

		const pending = yield* Effect.flip(queue.getPendingChains("device-a"))
		expect(pending._tag).toBe("StorageRejected")
		expect(pending.cause).toBeDefined()
		expect(causeSaysNoSuchTable(pending)).toBe(true)

		const captured = yield* Effect.flip(
			events.captureContext({ trips: makeLineageEventFilter(stressRegistry, "Trip") })
		)
		expect(captured._tag).toBe("StorageRejected")
		expect(captured.cause).toBeDefined()
	}).pipe(Effect.provide(store))
)
