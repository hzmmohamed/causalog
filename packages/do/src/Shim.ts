/**
 * A Durable Object's SQL storage in Node, over `node:sqlite`, for tests: it has the shape of the object's
 * `ctx.storage` (`sql.exec`, `sql.databaseSize`, `transactionSync`, `transaction`) and refuses what the object
 * refuses: a transaction statement, more than 100 bound parameters, a statement over 100,000 bytes, a value or a row
 * over 8 MB, a `LIKE` or `GLOB` pattern over 50 bytes, and, where this Node's `node:sqlite` takes limits, an
 * expression deeper than 100 levels. Storage only:
 * no alarms, sockets or key-value API.
 *
 * @since 0.1.0
 * @experimental
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { DatabaseSync } from "node:sqlite"
import type { StatementSync } from "node:sqlite"

import { Limits } from "./Limits.js"
import type {
	DurableObjectStorage,
	DurableObjectTransaction,
	SqlStorage,
	SqlStorageCursor,
	SqlStorageValue,
} from "./Storage.js"

/**
 * What {@link make} takes: the database's file, or none for a database in memory.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options {
	/** The SQLite file, created when missing. Without it the database is in memory and goes with {@link Shim.close}. */
	readonly filename?: string
}

/**
 * The storage {@link make} gives: a Durable Object's storage, and `close()` to close its database.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Shim extends DurableObjectStorage {
	/** Closes the database: a file keeps its rows for the next {@link make}. */
	close(): void
}

type Binding = string | number | null | Uint8Array

const encoder = new TextEncoder()

/** The transaction statements a Durable Object refuses, first word of a statement. */
const TRANSACTION_WORDS = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"])

/**
 * The statements of `query`, split at each `;` outside a string, a quoted name and a comment, each without its
 * comments and surrounding space; the empty ones are left out.
 */
const statementsOf = (query: string): Array<string> => {
	const statements: Array<string> = []
	let current = ""
	let i = 0
	while (i < query.length) {
		const c = query[i]!
		if (c === "-" && query[i + 1] === "-") {
			const end = query.indexOf("\n", i)
			i = end < 0 ? query.length : end + 1
			current += " "
		} else if (c === "/" && query[i + 1] === "*") {
			const end = query.indexOf("*/", i + 2)
			i = end < 0 ? query.length : end + 2
			current += " "
		} else if (c === "'" || c === '"' || c === "`" || c === "[") {
			const close = c === "[" ? "]" : c
			let j = i + 1
			while (j < query.length) {
				if (query[j] === close) {
					if (close !== "]" && query[j + 1] === close) j += 2
					else break
				} else j++
			}
			current += query.slice(i, j + 1)
			i = j + 1
		} else if (c === ";") {
			statements.push(current)
			current = ""
			i++
		} else {
			current += c
			i++
		}
	}
	statements.push(current)
	return statements.map((s) => s.trim()).filter((s) => s.length > 0)
}

/**
 * Whether `statement` has a parameter: `?` or `?1`, or `:name`, `@name` or `$name` where the sign starts a word (a `$`
 * inside an identifier, as in `a$b`, is part of it), outside a comment, a string and a quoted name.
 */
const hasParameters = (statement: string): boolean => {
	let i = 0
	while (i < statement.length) {
		const c = statement[i]!
		if (c === "-" && statement[i + 1] === "-") {
			const end = statement.indexOf("\n", i)
			i = end < 0 ? statement.length : end + 1
		} else if (c === "/" && statement[i + 1] === "*") {
			const end = statement.indexOf("*/", i + 2)
			i = end < 0 ? statement.length : end + 2
		} else if (c === "'" || c === '"' || c === "`" || c === "[") {
			const close = c === "[" ? "]" : c
			let j = i + 1
			while (j < statement.length) {
				if (statement[j] === close) {
					if (close !== "]" && statement[j + 1] === close) j += 2
					else break
				} else j++
			}
			i = j + 1
		} else if (c === "?") {
			return true
		} else if ((c === ":" || c === "@" || c === "$") && /[A-Za-z_]/.test(statement[i + 1] ?? "") && !/[A-Za-z0-9_$]/.test(statement[i - 1] ?? "")) {
			return true
		} else i++
	}
	return false
}

const refuseTransactionStatement = (statement: string): void => {
	const word = /^[A-Za-z]+/.exec(statement)?.[0]?.toUpperCase()
	if (word !== undefined && TRANSACTION_WORDS.has(word)) {
		throw new Error(
			`a Durable Object refuses ${word}: run the statements in storage.transactionSync(() => …) or storage.transaction(async (txn) => …)`
		)
	}
}

const isArrayBuffer = (value: unknown): value is ArrayBuffer =>
	Object.prototype.toString.call(value) === "[object ArrayBuffer]"

/**
 * A bound value as `node:sqlite` takes it, and its size in bytes (a number's is 8), as a Durable Object binds it: a
 * number as a real, `undefined` as null, an `ArrayBuffer` or a typed array as a blob, a bigint refused, and anything
 * else (a boolean, an object) as the text `String(value)` gives, as `"true"`.
 */
const toBinding = (value: unknown): { readonly binding: Binding; readonly bytes: number } => {
	if (value === null || value === undefined) return { binding: null, bytes: 0 }
	if (typeof value === "number") return { binding: value, bytes: 8 }
	if (isArrayBuffer(value)) return { binding: new Uint8Array(value), bytes: value.byteLength }
	if (ArrayBuffer.isView(value)) {
		const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
		return { binding: bytes, bytes: bytes.byteLength }
	}
	if (typeof value === "bigint") throw new TypeError("Cannot convert a BigInt value to a number")
	const text = typeof value === "string" ? value : String(value)
	return { binding: text, bytes: encoder.encode(text).length }
}

/** A value read back as a Durable Object gives it: a blob as an `ArrayBuffer` of its own. */
const fromColumn = (value: unknown): SqlStorageValue => {
	if (value instanceof Uint8Array) return value.slice().buffer
	if (typeof value === "bigint") return Number(value)
	return value as SqlStorageValue
}

const tooLarge = (what: string, bytes: number): Error =>
	new Error(`a Durable Object refuses ${what} of ${bytes} bytes: the most is ${Limits.rowBytes} (Limits.rowBytes)`)

/** The checks of the statement as a whole and of its bound values, before SQLite sees it. */
const checkLimits = (query: string, bindings: ReadonlyArray<unknown>): Array<Binding> => {
	const statementBytes = encoder.encode(query).length
	if (statementBytes > Limits.statementBytes) {
		throw new Error(
			`a Durable Object refuses a statement of ${statementBytes} bytes: the most is ${Limits.statementBytes} (Limits.statementBytes)`
		)
	}
	if (bindings.length > Limits.boundParameters) {
		throw new Error(
			`a Durable Object refuses ${bindings.length} bound parameters: the most is ${Limits.boundParameters} (Limits.boundParameters)`
		)
	}
	let total = 0
	const out = bindings.map((value) => {
		const { binding, bytes } = toBinding(value)
		if (bytes > Limits.rowBytes) throw tooLarge("a value", bytes)
		total += bytes
		return binding
	})
	// A row holds the values bound together: their sum over the limit is a row over it.
	if (total > Limits.rowBytes) throw tooLarge("a row", total)
	return out
}

/** The limits SQLite enforces itself, where this Node's `node:sqlite` takes them. */
const sqliteLimits = {
	length: Limits.rowBytes,
	sqlLength: Limits.statementBytes,
	variableNumber: Limits.boundParameters,
	exprDepth: Limits.expressionDepth,
	likePatternLength: Limits.likePatternBytes,
}

const open = (location: string): DatabaseSync => {
	try {
		// An older node:sqlite ignores an option it does not know, or refuses it: either way the checks above still run.
		return new DatabaseSync(location, { limits: sqliteLimits } as ConstructorParameters<typeof DatabaseSync>[1])
	} catch {
		return new DatabaseSync(location)
	}
}

/** SQLite's own `LIKE` and `GLOB`, on a database of their own: what the shim's checked ones hand a pattern to. */
let builtIn: { readonly like2: StatementSync; readonly like3: StatementSync; readonly glob: StatementSync } | undefined

const builtInMatchers = () => {
	if (builtIn === undefined) {
		const db = new DatabaseSync(":memory:")
		builtIn = {
			like2: db.prepare("SELECT ? LIKE ? AS m"),
			like3: db.prepare("SELECT ? LIKE ? ESCAPE ? AS m"),
			glob: db.prepare("SELECT ? GLOB ? AS m"),
		}
	}
	return builtIn
}

type SqlArgument = null | number | bigint | string | Uint8Array

/** Refuses a `LIKE` or `GLOB` pattern over {@link Limits.likePatternBytes}, as the object does. */
const checkPattern = (pattern: SqlArgument): void => {
	if (pattern === null) return
	const bytes = pattern instanceof Uint8Array ? pattern.byteLength : encoder.encode(String(pattern)).length
	if (bytes > Limits.likePatternBytes) {
		throw new Error(
			`LIKE or GLOB pattern too complex: a Durable Object refuses a pattern of ${bytes} bytes, the most is ${Limits.likePatternBytes} (Limits.likePatternBytes)`
		)
	}
}

const matched = (statement: StatementSync, ...values: Array<SqlArgument>) =>
	(statement.get(...values) as { m: number | null }).m

/**
 * `LIKE` and `GLOB` in `db` that refuse a pattern over 50 bytes, whatever this Node's `node:sqlite` passes on to
 * SQLite's own limit, and otherwise answer as SQLite's own (`X LIKE Y` calls `like(Y, X)`).
 */
const checkPatterns = (db: DatabaseSync): void => {
	// An integer comes as a bigint and is bound back as one: as a number it would be bound back as a real, and
	// `12 LIKE '%2'` would read `12.0`.
	const options = { deterministic: true, directOnly: false, useBigIntArguments: true }
	db.function("like", options, (pattern: SqlArgument, value: SqlArgument) => {
		checkPattern(pattern)
		return matched(builtInMatchers().like2, value, pattern)
	})
	db.function("like", options, (pattern: SqlArgument, value: SqlArgument, escape: SqlArgument) => {
		checkPattern(pattern)
		return matched(builtInMatchers().like3, value, pattern, escape)
	})
	db.function("glob", options, (pattern: SqlArgument, value: SqlArgument) => {
		checkPattern(pattern)
		return matched(builtInMatchers().glob, value, pattern)
	})
}

const makeCursor = <T extends Record<string, SqlStorageValue>>(
	columnNames: Array<string>,
	rows: ReadonlyArray<ReadonlyArray<SqlStorageValue>>
): SqlStorageCursor<T> => {
	const asObject = (values: ReadonlyArray<SqlStorageValue>): T => {
		const row: Record<string, SqlStorageValue> = {}
		columnNames.forEach((name, i) => {
			row[name] = values[i] ?? null
		})
		return row as T
	}
	return {
		columnNames,
		[Symbol.iterator]: () => rows.map(asObject)[Symbol.iterator](),
		toArray: () => rows.map(asObject),
		one: () => {
			if (rows.length !== 1) throw new Error(`Expected exactly one result from SQL query, but got ${rows.length}.`)
			return asObject(rows[0]!)
		},
		raw: <U extends Array<SqlStorageValue>>() => rows.map((values) => [...values] as U)[Symbol.iterator](),
	}
}

/**
 * A new Durable Object storage over `node:sqlite`, in memory or in `options.filename`. It is synchronous, as the
 * object's storage is, and `close()` closes its database.
 *
 * **Example** (Test an object's table in Node)
 *
 * ```ts
 * import { DurableObjectStorage } from "@causalog/do/testing"
 *
 * const storage = DurableObjectStorage.make()
 * storage.sql.exec("CREATE TABLE parcels (id TEXT PRIMARY KEY, weight REAL)")
 * storage.transactionSync(() => {
 *   storage.sql.exec("INSERT INTO parcels VALUES (?, ?)", "p1", 2.5)
 *   storage.sql.exec("INSERT INTO parcels VALUES (?, ?)", "p2", 0.75)
 * })
 * export const count = storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM parcels").one().n
 * storage.close()
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = (options?: Options): Shim => {
	const db = open(options?.filename ?? ":memory:")
	checkPatterns(db)
	let savepoints = 0

	const run = (statement: string, bindings: Array<Binding>): { columnNames: Array<string>; rows: Array<Array<SqlStorageValue>> } => {
		const prepared = db.prepare(statement)
		const columnNames = prepared.columns().map((column) => column.name)
		if (columnNames.length === 0) {
			prepared.run(...bindings)
			return { columnNames, rows: [] }
		}
		const arrays = typeof prepared.setReturnArrays === "function"
		if (arrays) prepared.setReturnArrays(true)
		const rows = prepared.all(...bindings).map((row) => {
			const values = arrays ? (row as unknown as ReadonlyArray<unknown>) : columnNames.map((name) => (row as Record<string, unknown>)[name])
			return values.map(fromColumn)
		})
		return { columnNames, rows }
	}

	const sql: SqlStorage = {
		exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: Array<unknown>): SqlStorageCursor<T> => {
			const values = checkLimits(query, bindings)
			const statements = statementsOf(query)
			statements.forEach(refuseTransactionStatement)
			// As on the object: the values bind to the last statement, and one before it that has parameters is refused.
			if (statements.slice(0, -1).some(hasParameters)) {
				throw new Error("When executing multiple SQL statements in a single call, only the last statement can have parameters.")
			}
			let last: { columnNames: Array<string>; rows: Array<Array<SqlStorageValue>> } = { columnNames: [], rows: [] }
			// The statements one at a time; a query of one as written, comments and all.
			const each = statements.length > 1 ? statements : [query]
			each.forEach((statement, i) => {
				last = run(statement, i === each.length - 1 ? values : [])
			})
			return makeCursor<T>(last.columnNames, last.rows)
		},
		get databaseSize() {
			const { page_count, page_size } = db.prepare("SELECT page_count, page_size FROM pragma_page_count(), pragma_page_size()").get() as {
				page_count: number
				page_size: number
			}
			return page_count * page_size
		},
	}

	/** Opens a savepoint of its own, and gives the way to keep or discard what ran since. */
	const savepoint = () => {
		const name = `causalog_shim_${++savepoints}`
		db.exec(`SAVEPOINT ${name}`)
		return {
			release: () => db.exec(`RELEASE ${name}`),
			discard: () => db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`),
		}
	}

	const transactionSync = <T>(closure: () => T): T => {
		const point = savepoint()
		let value: T
		try {
			value = closure()
		} catch (error) {
			point.discard()
			throw error
		}
		point.release()
		return value
	}

	/**
	 * A queue of `transaction()` calls: the end of the last one queued. Each starts once the one before it has
	 * finished, as on the object.
	 */
	interface Queue {
		last: Promise<unknown>
	}
	/** The queue of calls made outside any transaction. */
	const outside: Queue = { last: Promise.resolve() }
	/**
	 * The queue of the transaction running in this async context: each running transaction has its own, so a call made
	 * inside it nests in it (it does not wait for it), and two such calls that overlap run one after the other.
	 */
	const current = new AsyncLocalStorage<Queue>()

	const transaction = <T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> => {
		const queue = current.getStore() ?? outside
		const run = queue.last.then(() => current.run({ last: Promise.resolve() }, () => runTransaction(closure)))
		queue.last = run.then(
			() => undefined,
			() => undefined
		)
		return run
	}

	const runTransaction = async <T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> => {
		const point = savepoint()
		let rolledBack = false
		let value: T
		try {
			value = await closure({
				rollback: () => {
					rolledBack = true
				},
			})
		} catch (error) {
			point.discard()
			throw error
		}
		if (rolledBack) point.discard()
		else point.release()
		return value
	}

	return { sql, transactionSync, transaction, close: () => db.close() }
}
