/**
 * #223 (C12): one table of probes of a Durable Object's storage, run on the Node shim by `Workerd.test.ts` and inside
 * `workerd` by the harness's Worker, each on a fresh object. Both must give the same verdict on each probe. A probe
 * is a function of the object's `ctx.storage` and nothing else, so this module imports nothing of Node: the
 * harness bundles it into its Worker as it is.
 *
 * `wideAnswers` is the other half of C2: the filter of 120 tags and the one of 60 payload conditions, read through
 * the store. `Workerd.test.ts` reads them on the memory store; the Worker reads them on `UnitStore.layer` over the
 * object's storage (`wideOn`).
 */
import { DateTime, Effect, Schema as S, Stream } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import * as Do from "../../index.js"

import type { DurableObjectStorage } from "../../index.js"

/** What a probe observed: refused (it threw, or its promise rejected), or accepted with what it read back. */
export type Verdict = { readonly refused: true } | { readonly accepted: unknown }

/** One probe: a name that says what it does and which verdict is expected of the object, and its body. */
export interface Probe {
	readonly name: string
	readonly run: (storage: DurableObjectStorage) => unknown
}

/** A value as JSON can carry it, with its JavaScript type: a blob's bytes, a number's integer-ness. */
const described = (value: unknown): unknown => {
	if (value === null) return { type: "null" }
	if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
		return { type: "ArrayBuffer", bytes: Array.from(new Uint8Array(value as ArrayBuffer)) }
	}
	if (typeof value === "number") return { type: "number", value, integer: Number.isInteger(value) }
	if (typeof value === "string") return { type: "string", length: value.length, value: value.length > 64 ? value.slice(0, 64) : value }
	if (Array.isArray(value)) return value.map(described)
	if (typeof value === "object") {
		return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, v]) => [key, described(v)]))
	}
	return { type: typeof value, value: String(value) }
}

/** The verdict of `probe` on `storage`. */
export const verdictOf = async (probe: Probe, storage: DurableObjectStorage): Promise<Verdict> => {
	try {
		return { accepted: described(await probe.run(storage)) }
	} catch {
		return { refused: true }
	}
}

const rows = (storage: DurableObjectStorage, query: string, ...bindings: Array<unknown>) =>
	storage.sql.exec(query, ...bindings).toArray()

/** `count` placeholders summed: `SELECT ? + ? + … AS total`. */
const parameters = (storage: DurableObjectStorage, count: number) =>
	rows(storage, `SELECT ${Array.from({ length: count }, () => "?").join(" + ")} AS total`, ...Array.from({ length: count }, () => 1))

/** A statement of exactly `bytes` UTF-8 bytes: a string literal padded to the length. */
const statementOf = (bytes: number) => {
	const head = "SELECT length('"
	const tail = "') AS n"
	return `${head}${"x".repeat(bytes - head.length - tail.length)}${tail}`
}

/** One row of the values given, stored in a table of no type affinity, and their lengths read back. */
const storedRow = (storage: DurableObjectStorage, ...values: ReadonlyArray<string>) => {
	const columns = values.map((_, i) => `c${i}`)
	storage.sql.exec(`CREATE TABLE big (${columns.join(", ")})`)
	storage.sql.exec(`INSERT INTO big VALUES (${values.map(() => "?").join(", ")})`, ...values)
	return rows(storage, `SELECT ${columns.map((c) => `length(${c}) AS ${c}`).join(", ")} FROM big`)
}

/** `terms` comparisons joined by `OR`, over a column, so nothing is folded away before the depth is checked. */
const joinedOrs = (storage: DurableObjectStorage, terms: number) =>
	rows(
		storage,
		`SELECT count(*) AS n FROM (SELECT 1 AS x) WHERE ${Array.from({ length: terms }, (_, i) => `x = ${i}`).join(" OR ")}`
	)

/** A value bound, stored in a column of no type affinity, and read back with SQLite's own name for its type. */
const roundTrip = (storage: DurableObjectStorage, value: unknown) => {
	storage.sql.exec("CREATE TABLE kept (v)")
	storage.sql.exec("INSERT INTO kept VALUES (?)", value)
	return rows(storage, "SELECT v, typeof(v) AS t FROM kept")
}

const table = (storage: DurableObjectStorage) => {
	storage.sql.exec("CREATE TABLE t (a TEXT, b INTEGER)")
}

/** The expression-depth probe this Node's shim may be unable to enforce (C2: the only one that may be listed). */
export const expressionDepthRefused = "expression depth: 120 comparisons joined by OR are refused"

/** Each limit of `Limits` on both sides, then the other things the store relies on. */
export const probes: ReadonlyArray<Probe> = [
	// Bound parameters: 100 (Limits.boundParameters).
	{ name: "parameters: 100 bound parameters are accepted", run: (storage) => parameters(storage, 100) },
	{ name: "parameters: 101 bound parameters are refused", run: (storage) => parameters(storage, 101) },
	// Statement length: 100,000 bytes (Limits.statementBytes).
	{ name: "statement bytes: a statement of 100,000 bytes is accepted", run: (storage) => rows(storage, statementOf(100_000)) },
	{ name: "statement bytes: a statement of 100,001 bytes is refused", run: (storage) => rows(storage, statementOf(100_001)) },
	// One value: workerd took 8,000,000 bytes and refused 8,390,000 (Limits.rowBytes).
	{ name: "value: a string of 8,000,000 bytes is accepted", run: (storage) => storedRow(storage, "v".repeat(8_000_000)) },
	{ name: "value: a string of 8,390,000 bytes is refused", run: (storage) => storedRow(storage, "v".repeat(8_390_000)) },
	// One row: two values of 5 MB are over it.
	{
		name: "row: a row of two values of 4,000,000 bytes is accepted",
		run: (storage) => storedRow(storage, "l".repeat(4_000_000), "r".repeat(4_000_000)),
	},
	{
		name: "row: a row of two values of 5,000,000 bytes is refused",
		run: (storage) => storedRow(storage, "l".repeat(5_000_000), "r".repeat(5_000_000)),
	},
	// Expression depth: 100 (Limits.expressionDepth).
	{ name: "expression depth: 50 comparisons joined by OR are accepted", run: (storage) => joinedOrs(storage, 50) },
	{ name: expressionDepthRefused, run: (storage) => joinedOrs(storage, 120) },
	// LIKE pattern: 50 bytes (Limits.likePatternBytes).
	{
		name: "LIKE pattern: a pattern of 50 bytes is accepted",
		run: (storage) => rows(storage, "SELECT 'abc' LIKE ? AS m", `${"a".repeat(49)}%`),
	},
	{
		name: "LIKE pattern: a pattern of 51 bytes is refused",
		run: (storage) => rows(storage, "SELECT 'abc' LIKE ? AS m", `${"a".repeat(50)}%`),
	},
	// Transaction SQL: the object runs its own transactions.
	{ name: "transaction SQL: BEGIN TRANSACTION is refused", run: (storage) => rows(storage, "BEGIN TRANSACTION") },
	{ name: "transaction SQL: SAVEPOINT is refused", run: (storage) => rows(storage, "SAVEPOINT s") },
	{ name: "transaction SQL: COMMIT is refused", run: (storage) => rows(storage, "COMMIT") },
	// Several statements in one call.
	{
		name: "several statements: three in one call run, and the last one's rows come back",
		run: (storage) => rows(storage, "CREATE TABLE m (x); INSERT INTO m VALUES (1), (2); SELECT x FROM m ORDER BY x"),
	},
	{
		name: "several statements: two in one call with a bound value, and where the value went",
		run: (storage) => {
			const last = rows(storage, "CREATE TABLE m (x); INSERT INTO m VALUES (?)", 1)
			return { last, kept: rows(storage, "SELECT x FROM m") }
		},
	},
	// The schema, as the store reads it.
	{
		name: "pragma_table_info: a table's columns",
		run: (storage) => {
			table(storage)
			return rows(storage, "SELECT name, type FROM pragma_table_info('t') ORDER BY cid")
		},
	},
	{
		name: "PRAGMA table_info: a table's columns, as a statement",
		run: (storage) => {
			table(storage)
			return rows(storage, "PRAGMA table_info(t)")
		},
	},
	{
		name: "json_each: the elements of a bound array",
		run: (storage) => rows(storage, "SELECT key, value FROM json_each(?) ORDER BY key", "[3, \"four\", 5.5]"),
	},
	// Transactions within transactions.
	{
		name: "a transaction nested in a transaction and rolled back keeps the outer one's writes",
		run: async (storage) => {
			table(storage)
			await storage.transaction(async () => {
				storage.sql.exec("INSERT INTO t VALUES ('outer-before', 1)")
				await storage.transaction(async (inner) => {
					storage.sql.exec("INSERT INTO t VALUES ('inner', 2)")
					inner.rollback()
				})
				storage.sql.exec("INSERT INTO t VALUES ('outer-after', 3)")
			})
			return rows(storage, "SELECT a, b FROM t ORDER BY b")
		},
	},
	{
		name: "a transactionSync nested in a transactionSync that throws is undone alone",
		run: (storage) => {
			table(storage)
			storage.transactionSync(() => {
				storage.sql.exec("INSERT INTO t VALUES ('outer-before', 1)")
				try {
					storage.transactionSync(() => {
						storage.sql.exec("INSERT INTO t VALUES ('inner', 2)")
						throw new Error("undo the inner one")
					})
				} catch {
					// The inner one is undone; the outer one goes on.
				}
				storage.sql.exec("INSERT INTO t VALUES ('outer-after', 3)")
			})
			return rows(storage, "SELECT a, b FROM t ORDER BY b")
		},
	},
	{
		name: "an async function given to transactionSync",
		run: async (storage) => {
			table(storage)
			const returned = storage.transactionSync((async () => {
				storage.sql.exec("INSERT INTO t VALUES ('async', 1)")
			}) as () => unknown)
			const settled = await Promise.resolve(returned).then(
				() => "resolved",
				() => "rejected"
			)
			return { promise: returned instanceof Promise, settled, rows: rows(storage, "SELECT a, b FROM t") }
		},
	},
	// The type each bound value comes back as, stored and read.
	{ name: "a bound string comes back as a string", run: (storage) => roundTrip(storage, "parcel") },
	{ name: "a bound integer comes back as an integer", run: (storage) => roundTrip(storage, 7) },
	{ name: "a bound fraction comes back as a fraction", run: (storage) => roundTrip(storage, 2.5) },
	{ name: "a bound boolean comes back as the object gives it", run: (storage) => roundTrip(storage, true) },
	{ name: "a bound null comes back as null", run: (storage) => roundTrip(storage, null) },
	{ name: "bound bytes come back as an ArrayBuffer of the same bytes", run: (storage) => roundTrip(storage, new Uint8Array([0, 1, 254, 255]).buffer) },
]

// ---------------------------------------------------------------------------
// The two wide filters (#683's), read through the store
// ---------------------------------------------------------------------------

const wideTags = Array.from({ length: 120 }, (_, i) => `T${String(i).padStart(3, "0")}`)

/** A registry of 120 tags, each event one fact per `n`. */
export const wide = Registry.define({
	Wide: Object.fromEntries(wideTags.map((tag) => [tag, { payload: { n: S.Number, k: S.Number }, oneFactPer: ["n"] }])) as Record<
		string,
		{ readonly payload: { readonly n: typeof S.Number; readonly k: typeof S.Number }; readonly oneFactPer: readonly ["n"] }
	>,
})

const kit = Model.kit(wide)
const occurredAt = DateTime.makeUnsafe(Date.UTC(2027, 0, 1))

/** 200 events: one of each tag, then 80 more of `T000`. */
const seed = () => {
	let chain = DraftEventChain.make(wide)
	for (let n = 0; n < 200; n++) {
		chain = chain.add({ tag: n < 120 ? wideTags[n]! : wideTags[0]!, payload: { n, k: n % 7 }, backlinks: {}, occurredAt } as never)
	}
	return chain
}

/** What the store answers for each wide filter: the ids `query` gives, in order, and `count`. */
export interface WideAnswers {
	readonly [filter: string]: { readonly ids: ReadonlyArray<string>; readonly count: number }
}

/** The 200 events appended, then the filter of all 120 tags and the one of 60 payload conditions, each read and counted. */
export const wideAnswers: Effect.Effect<WideAnswers, unknown, EventStore> = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(seed())
	const filters = {
		allTags: kit.Filter.tag(...(wideTags as [string, ...Array<string>])),
		payload60: kit.Filter.tag(wideTags[0]!).wherePredicate({
			or: Array.from({ length: 60 }, (_, j) => ({ "==": [{ var: "n" }, 120 + 2 * j] })),
		} as never),
	}
	const answers: Record<string, { ids: ReadonlyArray<string>; count: number }> = {}
	for (const [name, filter] of Object.entries(filters)) {
		const ids = Array.from(yield* Stream.runCollect(store.query(filter as never)), (event) => (event as { id: string }).id)
		answers[name] = { ids, count: yield* store.count(filter as never) }
	}
	return answers
})

/** `wideAnswers` on the unit store of the object whose storage is `storage`: what the Worker answers. */
export const wideOn = (storage: DurableObjectStorage): Promise<WideAnswers> =>
	Effect.runPromise(wideAnswers.pipe(Effect.provide(Do.UnitStore.layer(wide, { storage }))))
