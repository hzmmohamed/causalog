/**
 * #366 (G3a): a store author's classifier, `storageFailureOf` (`causalog/store/authoring`), names a driver's
 * failure by its cause: a server it cannot reach is `StorageUnreachable`, a lost race or a held lock that clears
 * by waiting is `StorageBusy`, and anything else the database refused is `StorageRejected`. The cause is kept as
 * the failure's cause. Its SQLSTATEs and Node codes are `TransientError.ts`'s; SQLite's `SQLITE_LOCKED`, and a
 * lock timeout with no code, are not waited out (P-2).
 */
import {
	ConnectionError,
	DeadlockError,
	LockTimeoutError,
	SerializationError,
	SqlError,
} from "effect/sql/SqlError"
import { describe, expect, it } from "@effect/vitest"

import * as Authoring from "../store-authoring.js"

const withCode = (code: string, message = "boom") => Object.assign(new Error(message), { code })

const cases: ReadonlyArray<readonly [cause: unknown, tag: string]> = [
	[new SqlError({ reason: new ConnectionError({ cause: new Error("socket closed") }) }), "StorageUnreachable"],
	[{ code: "08006" }, "StorageUnreachable"],
	[{ code: "57P01" }, "StorageUnreachable"],
	[{ code: "53300" }, "StorageUnreachable"],
	[withCode("ECONNRESET"), "StorageUnreachable"],
	[new Error("Connection terminated unexpectedly"), "StorageUnreachable"],
	[new SqlError({ reason: new DeadlockError({ cause: new Error("deadlock detected") }) }), "StorageBusy"],
	[
		new SqlError({ reason: new SerializationError({ cause: new Error("could not serialize access") }) }),
		"StorageBusy",
	],
	[{ code: "40P01" }, "StorageBusy"],
	[{ code: "55P03" }, "StorageBusy"],
	[{ code: "SQLITE_BUSY" }, "StorageBusy"],
	[{ code: "23505" }, "StorageRejected"],
	[{ code: "42P01" }, "StorageRejected"],
	[{ code: "SQLITE_LOCKED" }, "StorageRejected"],
	[new SqlError({ reason: new LockTimeoutError({ cause: new Error("database is locked") }) }), "StorageRejected"],
	[new Error("syntax error"), "StorageRejected"],
	// Three levels deep: an Error whose cause's cause is the connection's SQLSTATE.
	[new Error("outer", { cause: new Error("middle", { cause: { code: "08006" } }) }), "StorageUnreachable"],
]

describe("storageFailureOf (#366)", () => {
	it.fails("#366: a driver failure is classified by its cause", () => {
		for (const [cause, tag] of cases) {
			// @ts-expect-error #366: not built yet
			const failure = Authoring.storageFailureOf(cause)
			expect(failure._tag, String((cause as { code?: unknown }).code ?? cause)).toBe(tag)
			expect(failure.cause).toBe(cause)
		}

		// @ts-expect-error #366: not built yet
		const unreachable = Authoring.storageFailureOf({ code: "08006" }, "reading the events")
		expect(unreachable._tag).toBe("StorageUnreachable")
		expect(unreachable.message).toBe("reading the events")
		// @ts-expect-error #366: not built yet
		const rejected = Authoring.storageFailureOf({ code: "23505" }, "writing a chain")
		expect(rejected._tag).toBe("StorageRejected")
		expect(rejected.message).toBe("writing a chain")
	})
})
