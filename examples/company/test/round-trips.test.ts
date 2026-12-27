// DR-19's evidence (DEP01, PR97): round trips per command between the store and Postgres, against the Neon branch
// `.github/workflows/deploy-smoke.yml` creates for the run. A throwaway measurement, not part of any package: it runs
// only when given a database, `GES_MEASURE_URL=postgres://… pnpm exec vitest run test/round-trips.test.ts`.
//
// - Hyperdrive carries the Postgres wire protocol that `@effect/sql-pg` speaks, so the store's round trips over
//   Hyperdrive are the round trips counted here on the wire: one each time the client writes after it has read.
//   The connection is opened before counting (Hyperdrive keeps its origin connections pooled).
// - Neon's serverless driver has two transports. Over WebSocket it carries the same wire protocol, so the same
//   count, plus the WebSocket's setup per connection. Over HTTP (`neon()`, a `POST /sql` per statement) every
//   statement is its own round trip and a transaction is one batch of statements fixed in advance, so a command
//   that reads its requirement and then decides cannot run over HTTP in one transaction: it needs the WebSocket.
//   The per-statement HTTP time is measured below with the request the driver sends.
import * as net from "node:net"
import { Duplex } from "node:stream"
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { Postgres } from "@causalog/postgres"
import { describe, expect, it } from "vitest"
import { company } from "../src/Company.ts"
import { runCall } from "../src/Day.ts"

const url = process.env["GES_MEASURE_URL"]

/** Its own table, so the measurement never meets the deployed Worker's events. */
const tableName = "dr19_events"

/** The wire, counted: the round trips (a write after a read). */
const wire = { roundTrips: 0, lastWasRead: true }

/** A Duplex around a TCP socket that counts round trips; `@effect/sql-pg` negotiates TLS over it. */
const countingStream = (host: string, port: number) => (): Duplex => {
	const socket = net.connect({ host, port })
	const duplex: Duplex = new Duplex({
		write(chunk: Buffer, _encoding, callback) {
			if (wire.lastWasRead) wire.roundTrips++
			wire.lastWasRead = false
			socket.write(chunk, callback)
		},
		read() {
			socket.resume()
		},
		final(callback) {
			socket.end(callback)
		},
		destroy(error, callback) {
			socket.destroy(error ?? undefined)
			callback(error)
		},
	})
	socket.on("data", (chunk: Buffer) => {
		wire.lastWasRead = true
		if (!duplex.push(chunk)) socket.pause()
	})
	socket.on("end", () => duplex.push(null))
	socket.on("error", (error) => duplex.destroy(error))
	socket.on("connect", () => duplex.emit("connect"))
	return duplex
}

/** The median of `samples`. */
const median = (samples: ReadonlyArray<number>) => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!

describe.skipIf(url === undefined)(`round trips per command (DR-19)${url === undefined ? " (skipped: set GES_MEASURE_URL)" : ""}`, () => {
	it("records the store's round trips per command, and one round trip's time over the wire and over Neon's HTTP", async () => {
		const parsed = new URL(url!)
		const host = parsed.hostname
		const pg = PgClient.layer({
			url: Redacted.make(url!),
			stream: countingStream(host, parsed.port === "" ? 5432 : Number(parsed.port)),
			// A custom stream needs the server's name for TLS (Neon routes on it); a local database runs without TLS.
			...(parsed.searchParams.get("sslmode") === "require" ? { ssl: { servername: host } } : {}),
			// One connection, so every statement shares it and nothing is opened mid-measurement.
			maxConnections: 1,
			minConnections: 1,
		})
		const store = Postgres.layerServerless(company, { tableName }).pipe(
			Layer.provide(Layer.effectDiscard(Postgres.migrate({ tableName }))),
			Layer.provideMerge(pg)
		)

		/** Runs `effect` with the wire's counters reset after a warm-up, answering its round trips and statements. */
		const measured = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.gen(function* () {
				wire.roundTrips = 0
				wire.lastWasRead = true
				const start = performance.now()
				const result = yield* effect
				return { result, roundTrips: wire.roundTrips, ms: performance.now() - start }
			})

		const rows = await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql(tableName)}`
				// The wire's round trip: `SELECT 1`, ten times.
				const selectOne: Array<number> = []
				for (let i = 0; i < 10; i++) selectOne.push((yield* measured(sql`SELECT 1`)).ms)

				const ids: Record<string, string> = {}
				const call = (command: string, input: (ids: Record<string, string>) => unknown, courier?: string) =>
					runCall({ command, input, at: "08:00", ...(courier === undefined ? {} : { courier }) } as never, ids)
				const rows: Array<{ readonly what: string; readonly roundTrips: number; readonly ms: number }> = []
				const record = (what: string, m: { readonly roundTrips: number; readonly ms: number }) =>
					rows.push({ what, roundTrips: m.roundTrips, ms: m.ms })

				ids["depot"] = (yield* call("DepotOpened", () => ({ name: "Cairo East", city: "Cairo" }))).ids["depotOpened"]!
				ids["courier"] = (yield* call("CourierOnboarded", (i) => ({ depot: i["depot"], name: "Ada" }))).ids[
					"courierOnboarded"
				]!
				// Twice each, warm: the second of each is recorded.
				for (const n of [1, 2]) {
					const append = yield* measured(call("PackageRegistered", () => ({ ref: `PKG-${n}` })))
					ids[`pkg${n}`] = append.result.ids["packageRegistered"]!
					if (n === 2) record("append (PackageRegistered, a record)", append)
				}
				for (const n of [1, 2]) {
					const query = yield* measured(call("Scans" as never, (i) => ({ pkg: i[`pkg${n}`] })))
					if (n === 2) record("query (Scans of a package)", query)
				}
				for (const n of [1, 2]) {
					const command = yield* measured(
						call("AssignPackage", (i) => ({ package: i[`pkg${n}`], courier: i["courier"] }))
					)
					if (n === 2) record("command with a requirement (AssignPackage)", command)
				}
				return { rows, selectOne: median(selectOne) }
			}).pipe(Effect.provide(store)) as Effect.Effect<{ rows: Array<{ what: string; roundTrips: number; ms: number }>; selectOne: number }>
		)

		// Neon's serverless driver over HTTP: the request `neon()` sends for one statement, ten times.
		const http: Array<number> = []
		for (let i = 0; i < (host === "localhost" ? 0 : 10); i++) {
			const start = performance.now()
			const response = await fetch(`https://${host}/sql`, {
				method: "POST",
				headers: { "content-type": "application/json", "neon-connection-string": url! },
				body: JSON.stringify({ query: "SELECT 1", params: [] }),
			})
			expect(response.status).toBe(200)
			await response.json()
			http.push(performance.now() - start)
		}
		const httpRoundTrip = http.length === 0 ? Number.NaN : median(http)

		const lines = [
			"| What | Round trips (Hyperdrive; Neon WebSocket) | Time from the runner, Postgres wire | Neon HTTP: one request per statement, at the median below |",
			"|---|---|---|---|",
			...rows.rows.map(
				({ what, roundTrips, ms }) =>
					`| ${what} | ${roundTrips} | ${ms.toFixed(0)} ms | ${roundTrips} × ${httpRoundTrip.toFixed(0)} ms ≈ ${(roundTrips * httpRoundTrip).toFixed(0)} ms |`
			),
			"",
			`One round trip, median of 10 \`SELECT 1\`: Postgres wire ${rows.selectOne.toFixed(1)} ms; Neon HTTP (\`POST /sql\`) ${httpRoundTrip.toFixed(1)} ms.`,
		]
		console.log(["[dr19]", ...lines].join("\n"))
		for (const row of rows.rows) expect(row.roundTrips).toBeGreaterThan(0)
	}, 180_000)
})
