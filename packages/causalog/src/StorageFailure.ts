/**
 * A driver's failure named by its cause ({@link storageFailureOf}): the one
 * place a store turns what its driver threw into `StorageUnreachable`,
 * `StorageBusy` or `StorageRejected`. The tables here are also what the
 * projector's retries read (`TransientError.ts`).
 *
 * @module
 */
import { StorageBusy, StorageRejected, StorageUnreachable } from "./StoreErrors.js"
import type { StorageFailure } from "./StoreErrors.js"

/**
 * Postgres SQLSTATEs that say the server cannot be used now, whatever the
 * statement: 57P01/57P02/57P03 (shutting down, crashed, still starting) and
 * 53300 (too many connections). Class 08 (connection exception) is matched by
 * its prefix ({@link codeIsUnreachable}).
 */
export const UNREACHABLE_SQLSTATES: ReadonlySet<string> = new Set(["57P01", "57P02", "57P03", "53300"])

/** Node socket errors: the connection to the database was lost or refused. */
export const UNREACHABLE_NODE_CODES: ReadonlySet<string> = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"ETIMEDOUT",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
])

/**
 * node-postgres reports a dropped or never-established connection as a plain
 * Error without a code; these are its messages (and the pool's).
 */
export const UNREACHABLE_MESSAGES: ReadonlyArray<RegExp> = [
	/Connection terminated/i,
	/timeout exceeded when trying to connect/i,
	/Client has encountered a connection error/i,
	/Connection ended unexpectedly/i,
]

/**
 * Postgres SQLSTATEs of a statement that lost to another: 40P01
 * deadlock_detected and 40001 serialization_failure (rerunning the
 * transaction is the documented remedy), and 55P03 lock_not_available (a
 * `lock_timeout` or NOWAIT gave up waiting).
 */
export const BUSY_SQLSTATES: ReadonlySet<string> = new Set(["40P01", "40001", "55P03"])

/** `effect/sql`'s classified reasons (`SqlError.reason._tag`) for a connection that is lost or retired. */
export const UNREACHABLE_REASONS: ReadonlySet<string> = new Set(["ConnectionError"])

/**
 * `effect/sql`'s classified reasons for a lost race. `LockTimeoutError` is not
 * one: SQLite's driver gives it to `SQLITE_BUSY` and `SQLITE_LOCKED` alike,
 * so the driver's own code decides (a Postgres lock timeout carries 55P03).
 */
export const BUSY_REASONS: ReadonlySet<string> = new Set(["DeadlockError", "SerializationError"])

/** Whether a driver's code says the storage cannot be reached: class 08, {@link UNREACHABLE_SQLSTATES}, a Node socket code. */
export const codeIsUnreachable = (code: string): boolean =>
	UNREACHABLE_SQLSTATES.has(code) ||
	UNREACHABLE_NODE_CODES.has(code) ||
	// Class 08: connection_exception and its subclasses (08000, 08003, 08006, …)
	(code.length === 5 && code.startsWith("08"))

/**
 * Whether a driver's code says the storage is busy: {@link BUSY_SQLSTATES}, or
 * SQLite's `SQLITE_BUSY` (another connection holds the lock, which clears by
 * waiting). SQLite's `SQLITE_LOCKED` (a statement of the same connection still
 * open) does not clear by waiting, so it is not busy.
 */
export const codeIsBusy = (code: string): boolean =>
	BUSY_SQLSTATES.has(code) || code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_")

const MAX_CAUSE_DEPTH = 8

type Kind = "unreachable" | "busy" | "rejected"

const isObject = (u: unknown): u is object => typeof u === "object" && u !== null

const stringField = (u: object, field: string): string | undefined => {
	const value = (u as Record<string, unknown>)[field]
	return typeof value === "string" ? value : undefined
}

const reasonTag = (u: object): string | undefined => {
	const reason = (u as { reason?: unknown }).reason
	return isObject(reason) ? stringField(reason, "_tag") : undefined
}

/** Every link of `u`'s chain: itself, its `cause`s and an `AggregateError`'s `errors`, depth first. */
const links = (u: unknown): ReadonlyArray<object> => {
	const seen: Array<object> = []
	const walk = (link: unknown, depth: number): void => {
		if (depth > MAX_CAUSE_DEPTH || !isObject(link) || seen.includes(link)) return
		seen.push(link)
		walk((link as { cause?: unknown }).cause, depth + 1)
		const errors = (link as { errors?: unknown }).errors
		if (Array.isArray(errors)) for (const e of errors) walk(e, depth + 1)
	}
	walk(u, 0)
	return seen
}

const ownKind = (link: object): Kind | undefined => {
	const tag = stringField(link, "_tag")
	if (tag === "StorageUnreachable") return "unreachable"
	if (tag === "StorageBusy") return "busy"
	const code = stringField(link, "code")
	const reason = reasonTag(link)
	const message = stringField(link, "message")
	if (
		(code !== undefined && codeIsUnreachable(code)) ||
		(reason !== undefined && UNREACHABLE_REASONS.has(reason)) ||
		(message !== undefined && UNREACHABLE_MESSAGES.some((re) => re.test(message)))
	)
		return "unreachable"
	if ((code !== undefined && codeIsBusy(code)) || (reason !== undefined && BUSY_REASONS.has(reason))) return "busy"
	return undefined
}

/** What `cause` says about the storage: unreachable anywhere along it wins, then busy; anything else is rejected. */
const kindOf = (cause: unknown): Kind => {
	const kinds = links(cause).map(ownKind)
	return kinds.includes("unreachable") ? "unreachable" : kinds.includes("busy") ? "busy" : "rejected"
}

/** The first driver code along `cause`'s chain (a SQLSTATE, a SQLite or Node code), if any. */
const codeOf = (cause: unknown): string | undefined => {
	for (const link of links(cause)) {
		const code = stringField(link, "code")
		if (code !== undefined) return code
	}
	return undefined
}

/** The first message along `cause`'s chain, or the cause as text. */
const messageOf = (cause: unknown): string => {
	for (const link of links(cause)) {
		const message = stringField(link, "message")
		if (message !== undefined && message !== "") return message
	}
	return typeof cause === "string" ? cause : String(cause)
}

/** Whether `u` is one of the three storage failures. */
export const isStorageFailure = (u: unknown): u is StorageFailure =>
	u instanceof StorageUnreachable || u instanceof StorageBusy || u instanceof StorageRejected

/**
 * A driver's failure as a storage failure, named by its cause: read along
 * `cause`'s chain (`cause`, an `AggregateError`'s `errors`), a lost or refused
 * connection anywhere is `StorageUnreachable` (`SqlError` reason
 * `ConnectionError`, SQLSTATE class 08, 57P01–57P03, 53300, a Node socket code
 * such as `ECONNRESET`, node-postgres's "Connection terminated"); otherwise a
 * lost race or a lock that clears by waiting is `StorageBusy` (reason
 * `DeadlockError` or `SerializationError`, 40P01, 40001, 55P03,
 * `SQLITE_BUSY`); anything else is `StorageRejected` (a constraint, a missing
 * table, a syntax error, `SQLITE_LOCKED`, a lock timeout with no code).
 *
 * The failure keeps `cause` as its `cause` and the first driver code found as
 * its `code`. Its message is `message`, or the first message along the chain.
 * A storage failure passed as `cause` is returned as it is.
 *
 * **Example** (A driver's error, named by its cause)
 *
 * ```ts
 * import { storageFailureOf } from "causalog/store/authoring"
 *
 * const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })
 * const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" })
 *
 * export const unreachable = storageFailureOf(reset)._tag // "StorageUnreachable"
 * export const busy = storageFailureOf(deadlock)._tag // "StorageBusy"
 * export const rejected = storageFailureOf(new Error("relation does not exist"))._tag // "StorageRejected"
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const storageFailureOf = (cause: unknown, message?: string): StorageFailure => {
	if (isStorageFailure(cause)) return cause
	const code = codeOf(cause)
	const fields = {
		message: message ?? messageOf(cause),
		...(code === undefined ? {} : { code }),
		cause,
	}
	switch (kindOf(cause)) {
		case "unreachable":
			return new StorageUnreachable(fields)
		case "busy":
			return new StorageBusy(fields)
		case "rejected":
			return new StorageRejected(fields)
	}
}

/**
 * What a key-value backing threw, as a storage failure (P-3): a backing says
 * "unreachable" or "busy" by throwing `StorageUnreachable` or `StorageBusy`,
 * which pass through as they are; anything else it throws is
 * `StorageRejected`, with the thrown value as its `cause`.
 *
 * **Example** (What a key-value backing threw)
 *
 * ```ts
 * import { StorageBusy } from "causalog"
 * import { backingFailureOf } from "causalog/store/authoring"
 *
 * export const passed = backingFailureOf(new StorageBusy({ message: "the namespace is locked" }))._tag // "StorageBusy"
 * export const other = backingFailureOf(new TypeError("value too large"), "put failed")._tag // "StorageRejected"
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const backingFailureOf = (thrown: unknown, message?: string): StorageFailure =>
	isStorageFailure(thrown)
		? thrown
		: new StorageRejected({ ...(message === undefined ? {} : { message }), cause: thrown })
