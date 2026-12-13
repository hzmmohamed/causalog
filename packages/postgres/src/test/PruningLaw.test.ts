/**
 * The pruning law (T50, `laws/StoreLaws.ts`): on every store, deleting any
 * set the store accepts never turns a refused check into an allowed one.
 *
 * The fixture is an access domain: a grant of a subject, a revocation that
 * backlinks the grant (the negating tag), and a note on a grant (a child that
 * negates nothing). The check is "granted and not revoked": the subjects some
 * grant without a revocation names. A store that drops the rule (a revocation
 * deleted alone, its grant kept) lets a revoked subject through, and the law
 * says so. Postgres runs with `GES_PG_URL` (skipped and listed otherwise).
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, ManagedRuntime, Schema as S, Stream } from "effect"
import { SqlClient } from "effect/sql"
import * as fc from "fast-check"

import { EventStore, Filter, Registry } from "causalog"
import { Memory } from "../../../causalog/src/memory.js"
import { Postgres } from "../index.js"
import { Sqlite } from "@causalog/sqlite"
import { History, StoreLaws } from "@causalog/testing/laws"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const accessRegistry = Registry.define({
	Access: {
		Granted: { payload: { subject: S.Literals(["ana", "ben", "cy"]), n: S.Number }, oneFactPer: ["subject", "n"] },
		Revoked: { payload: { why: S.String }, backlinks: { grant: "Granted" }, oneFactPer: ["grant", "why"] },
		Noted: { payload: { text: S.String }, backlinks: { grant: "Granted" }, oneFactPer: ["grant", "text"] },
	},
})

const NEGATING = ["Revoked"]

const idsOfTag = (tag: "Granted" | "Revoked") =>
	Effect.flatMap(EventStore, (store) =>
		store.query(Filter.tag(accessRegistry, [tag]), { decode: false }).pipe(
			Effect.flatMap(Stream.runCollect),
			Effect.map((nodes) => Array.from(nodes))
		)
	)

/** "Granted and not revoked": the subjects of grants no held revocation backlinks. */
const allowedSubjects = Effect.gen(function* () {
	const grants = yield* idsOfTag("Granted")
	const revoked = new Set((yield* idsOfTag("Revoked")).map((node) => String(node.parents["grant"])))
	return [
		...new Set(
			grants
				.filter((grant) => !revoked.has(String(grant.id)))
				.map((grant) => String((grant.encodedPayload as { subject: string }).subject))
		),
	].sort()
})

const HISTORIES = 200

const histories = History.accepted(accessRegistry, { maxEvents: 10 }).arbitrary

const runPruning = async <R>(
	name: string,
	layer: StoreLaws.PruningStoreLayer<R>,
	outside: Layer.Layer<R, unknown>,
	numRuns: number
): Promise<StoreLaws.Tally> => {
	const runtime = ManagedRuntime.make(outside)
	const tally = StoreLaws.emptyTally()
	const started = Date.now()
	try {
		await fc.assert(
			fc.asyncProperty(histories, fc.nat(), async (plan, seed) => {
				const pruning = await runtime.runPromise(
					StoreLaws.pruning(accessRegistry, layer, plan, { negatingTags: NEGATING, check: allowedSubjects, seed })
				)
				StoreLaws.record(tally, plan, undefined, undefined, { pruning })
			}),
			{ numRuns }
		)
	} finally {
		await runtime.dispose()
	}
	console.log(`${StoreLaws.describeTally(`${name}, pruning`, tally)}\n  ${((Date.now() - started) / 1000).toFixed(1)} s`)
	return tally
}

const TITLE = "deleting any set the store accepts never turns a refused check into an allowed one"

describe("pruning law: memory (T50)", () => {
	it(TITLE, async () => {
		const tally = await runPruning("memory", (registry, options) => Memory.layer(registry, options), Layer.empty, HISTORIES)
		// The law met the rule: some deletion was refused as NEGATES_HELD, and some went ahead.
		expect(tally.negatesHeld).toBeGreaterThan(0)
		expect(tally.pruned).toBeGreaterThan(0)
	}, 120_000)

	it("catches a store without the rule", async () => {
		// The same store, its negating tags dropped: a revocation goes alone.
		const broken: StoreLaws.PruningStoreLayer = (registry, { negatingTags: _, ...rest }) => Memory.layer(registry, rest)
		await expect(runPruning("memory without the rule", broken, Layer.empty, HISTORIES)).rejects.toThrow(/Property failed/)
		// The smallest case, a grant and its revocation: some seed deletes the revocation alone.
		const plan: History.HistoryPlan = {
			events: [
				{ tag: "Granted", parents: {}, payloadSeed: 0, time: 0 },
				{ tag: "Revoked", parents: { grant: 0 }, payloadSeed: 0, time: 0 },
			],
		}
		const outcomes = await Promise.all(
			Array.from({ length: 10 }, (_, seed) =>
				Effect.runPromise(
					Effect.flip(StoreLaws.pruning(accessRegistry, broken, plan, { negatingTags: NEGATING, check: allowedSubjects, seed }))
				).catch(() => undefined)
			)
		)
		const violations = outcomes.filter((v) => v !== undefined)
		expect(violations.length).toBeGreaterThan(0)
		expect(violations[0]).toMatchObject({ _tag: "StoreLawViolation", law: "pruning" })
		expect(violations[0]?.message).toMatch(/turned refused into allowed: \["(ana|ben|cy)"\]/)
		// The store with the rule passes the same case on every seed.
		for (let seed = 0; seed < 10; seed++) {
			await Effect.runPromise(
				StoreLaws.pruning(accessRegistry, (r, o) => Memory.layer(r, o), plan, { negatingTags: NEGATING, check: allowedSubjects, seed })
			)
		}
	}, 120_000)
})

describe("pruning law: SQLite (T50)", () => {
	it(TITLE, async () => {
		const tally = await runPruning(
			"SQLite",
			(registry, options) => Sqlite.layer(registry, options).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" }))),
			Layer.empty,
			HISTORIES
		)
		expect(tally.negatesHeld).toBeGreaterThan(0)
	}, 120_000)
})

describePg("pruning law: Postgres (T50)", () => {
	const tableName = "pruning_law_events"
	it(TITLE, async () => {
		const tally = await runPruning(
			"Postgres",
			(registry, options) =>
				Postgres.layer(registry, { tableName, ...options }).pipe(
					Layer.tap((context) =>
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient
							yield* sql`DELETE FROM ${sql(tableName)}`
						}).pipe(Effect.provide(context), Effect.orDie)
					)
				),
			TestSqlLayer,
			100
		)
		expect(tally.negatesHeld).toBeGreaterThan(0)
	}, 300_000)
})
