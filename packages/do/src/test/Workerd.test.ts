/**
 * #223 (C12): the store inside `workerd`, the runtime of Cloudflare Workers, pinned as a dev dependency of this
 * package (DR-34, as amended by Q-4: `workerd` alone, no wrangler, Miniflare or vitest-pool-workers).
 *
 * Each test starts `workerd` through the harness at `./workerd/Harness.ts`, loaded when the test runs: until it
 * exists, each test fails at that import. The harness bundles its Worker (with `./workerd/Probes.ts` and
 * `./workerd/Planted.ts`), starts the pinned `workerd` on it with SQLite-backed Durable Objects whose storage is on
 * disk in `dir`, and resolves once the Worker answers. What the tests ask of it:
 *
 * ```text
 * start({ dir }) -> { url, stop() }        stop() ends the process; the objects' storage stays in dir
 *
 * POST /conformance { subject }            subject "sqlite": the conformance suite on Sqlite.layer over
 *                                          DurableObjectSql, as in Conformance.test.ts; "unit": on UnitStore.layer,
 *                                          as in UnitStoreConformance.test.ts; "planted": the cases of Planted.ts.
 *                                          Each case on a fresh object, a case that runs 10 s reported as failed.
 *                                          The test asks for one subject at a time, never two at once. A case
 *                                          that needs two objects' storage at once is skipped, its message
 *                                          "needs two objects' storage at once".
 *   -> { cases: [{ title: [describe..., name], state: "passed" | "failed" | "skipped", message?, ms }] }
 * POST /probes                             each probe of Probes.ts, in order, on a fresh object, by verdictOf
 *   -> { verdicts: [{ name, verdict }] }
 * POST /wide                               Probes.ts's wideOn on a fresh object's storage -> WideAnswers
 *
 * The object named <name>, a unit store (UnitStore.layer) of the harness's registry; each event carries a number n:
 * GET  /unit/<name>/instance               -> { instance }: drawn once per instance of the object's class
 * GET  /unit/<name>/head                   -> { at }: the store's position now (captureContext's at)
 * GET  /unit/<name>/events                 -> { events: [{ id, n }] }: every event, in the store's order
 * POST /unit/<name>/append { n, at? }      appends one event carrying n; with at, validated against a context
 *                                          captured at at that reads every event of the unit
 *   -> 200 { stored: true, number }        number: the event's place in the log, counting from 1
 *   -> 409 { error: "ContextChanged" }     an event was stored after at
 * ```
 */
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { Memory } from "causalog/memory"
import { DurableObjectStorage } from "../testing.js"
import { expressionDepthRefused, probes, verdictOf, wide, wideAnswers } from "./workerd/Probes.js"

import type { Verdict, WideAnswers } from "./workerd/Probes.js"

// ---------------------------------------------------------------------------
// The harness, loaded when a test runs
// ---------------------------------------------------------------------------

interface Workerd {
	/** The Worker's address, as `http://127.0.0.1:<port>`. */
	readonly url: string
	/** Ends the process; the objects' storage stays in the `dir` it was started with. */
	readonly stop: () => Promise<void>
}

interface Harness {
	readonly start: (options: { readonly dir: string }) => Promise<Workerd>
}

/** Held in a variable, so type-checking and the bundler leave the import to run time. */
const harnessModule = "./workerd/Harness.js"

const loadHarness = async (): Promise<Harness> => (await import(/* @vite-ignore */ harnessModule)) as Harness

/** `workerd` on the harness's Worker, its storage in a directory of its own, for the length of `body`. */
const withWorkerd = async <A>(body: (workerd: Workerd, restart: () => Promise<Workerd>) => Promise<A>): Promise<A> => {
	const harness = await loadHarness()
	const dir = mkdtempSync(join(tmpdir(), "causalog-workerd-"))
	let running = await harness.start({ dir })
	try {
		return await body(running, async () => {
			await running.stop()
			running = await harness.start({ dir })
			return running
		})
	} finally {
		await running.stop()
		rmSync(dir, { recursive: true, force: true })
	}
}

/** A request to the Worker: its status and its JSON body. */
const call = async (workerd: Workerd, method: "GET" | "POST", path: string, body?: unknown) => {
	const response = await fetch(
		`${workerd.url}${path}`,
		method === "GET"
			? { method }
			: { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }
	)
	return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// C1: the conformance cases, on the shim and in workerd
// ---------------------------------------------------------------------------

type State = "passed" | "failed" | "skipped"

interface Case {
	readonly title: ReadonlyArray<string>
	readonly state: State
	readonly message?: string
	readonly ms: number
}

const packageDir = fileURLToPath(new URL("../..", import.meta.url))

/** The cases of a conformance file of this package as vitest runs them on the shim, by vitest's JSON reporter. */
const shimCases = (file: string): Promise<ReadonlyArray<Case>> =>
	new Promise((resolve, reject) => {
		const out = join(mkdtempSync(join(tmpdir(), "causalog-shim-")), "results.json")
		const cli = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs")
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")))
		const child = spawn(process.execPath, [cli, "run", file, "--reporter=json", `--outputFile=${out}`], {
			cwd: packageDir,
			env,
			stdio: "ignore",
		})
		child.on("error", reject)
		child.on("exit", (code) => {
			try {
				const results = JSON.parse(readFileSync(out, "utf8")) as {
					testResults: ReadonlyArray<{
						assertionResults: ReadonlyArray<{ ancestorTitles: ReadonlyArray<string>; title: string; status: string; duration?: number | null }>
					}>
				}
				resolve(
					results.testResults.flatMap((file) =>
						file.assertionResults.map((result) => ({
							title: [...result.ancestorTitles, result.title],
							state: result.status === "passed" ? "passed" : result.status === "failed" ? "failed" : "skipped",
							ms: result.duration ?? 0,
						}))
					)
				)
			} catch (error) {
				reject(new Error(`vitest on ${file} exited ${String(code)} without its results: ${String(error)}`))
			} finally {
				rmSync(dirname(out), { recursive: true, force: true })
			}
		})
	})

const conformance = async (workerd: Workerd, subject: "sqlite" | "unit" | "planted"): Promise<ReadonlyArray<Case>> => {
	const { status, body } = await call(workerd, "POST", "/conformance", { subject })
	expect(status, `POST /conformance ${subject}`).toBe(200)
	return body.cases as ReadonlyArray<Case>
}

const titled = (cases: ReadonlyArray<Case>, state?: State) =>
	cases
		.filter((c) => state === undefined || c.state === state)
		.map((c) => c.title.join(" > "))
		.sort()

/**
 * The export/import cases that build a second fresh store while the first is still read (`exportContract.ts`). A
 * Durable Object has one database and a case cannot reach another object's storage, so inside workerd each one the
 * shim runs is skipped, with this reason (#223's amendment 3).
 */
const needsTwoObjects = [
	"export, wipe, import: the same events in the same order, each with its payload revision",
	"an import over events the store holds already stores each once",
	"an event the store still has to send is pending after export, wipe, import; a received one is not",
	"sync progress is the same after export, wipe, import: uploaded, flagged, refused and quarantined, with their reasons",
	"an uploaded event not yet backed up stays undeletable after export, wipe, import, and a hub restore offers it again",
]
const twoObjectsReason = "needs two objects' storage at once"

/**
 * The Worker's run of a subject against the shim's run of the same suite: the same titles; the same skips, plus the
 * `twoObjects` cases the shim runs, skipped with their reason; every other case passed.
 */
const expectSameRun = (
	inWorkerd: ReadonlyArray<Case>,
	onShim: ReadonlyArray<Case>,
	options: { readonly atLeast: number; readonly skipped: "none" | "some"; readonly twoObjects: number }
) => {
	expect(titled(onShim, "failed"), "the shim's own run").toEqual([])
	if (options.skipped === "none") expect(titled(onShim, "skipped")).toEqual([])
	else expect(titled(onShim, "skipped").length).toBeGreaterThan(0)
	expect(titled(inWorkerd)).toEqual(titled(onShim))

	const twoObjects = onShim.filter(
		(c) =>
			c.state === "passed" &&
			(c.title[c.title.length - 2] ?? "").endsWith(": export and import") &&
			needsTwoObjects.includes(c.title[c.title.length - 1]!)
	)
	expect(twoObjects, "the cases that need two objects' storage at once").toHaveLength(options.twoObjects)
	expect(titled(inWorkerd, "skipped")).toEqual([...titled(onShim, "skipped"), ...titled(twoObjects)].sort())
	const joined = new Set(titled(twoObjects))
	for (const c of inWorkerd.filter((c) => joined.has(c.title.join(" > ")))) {
		expect(c.message, c.title.join(" > ")).toBe(twoObjectsReason)
	}

	const failed = inWorkerd.filter((c) => c.state === "failed").map((c) => `${c.title.join(" > ")}: ${c.message ?? ""}`)
	expect(failed).toEqual([])
	expect(titled(inWorkerd, "passed").length).toBeGreaterThanOrEqual(options.atLeast)
}

// ---------------------------------------------------------------------------
// C2: the probes
// ---------------------------------------------------------------------------

/** The probes this Node's shim cannot enforce, by name: their verdicts may differ. C2 allows expression depth only. */
const shimCannotEnforce: ReadonlyArray<string> = [expressionDepthRefused]

const onShim = async (): Promise<ReadonlyArray<{ name: string; verdict: Verdict }>> => {
	const verdicts: Array<{ name: string; verdict: Verdict }> = []
	for (const probe of probes) {
		const storage = DurableObjectStorage.make()
		try {
			verdicts.push({ name: probe.name, verdict: await verdictOf(probe, storage) })
		} finally {
			storage.close()
		}
	}
	return verdicts
}

// ---------------------------------------------------------------------------
// C3 and C4: a unit over HTTP
// ---------------------------------------------------------------------------

const unit = (name: string) => ({
	instance: async (workerd: Workerd) => (await call(workerd, "GET", `/unit/${name}/instance`)).body.instance as string,
	head: async (workerd: Workerd) => (await call(workerd, "GET", `/unit/${name}/head`)).body.at as string,
	events: async (workerd: Workerd) =>
		(await call(workerd, "GET", `/unit/${name}/events`)).body.events as ReadonlyArray<{ id: string; n: number }>,
	append: (workerd: Workerd, n: number, at?: string) =>
		call(workerd, "POST", `/unit/${name}/append`, at === undefined ? { n } : { n, at }),
})

/** Appends the events numbered `from` to `to`, one request each, in order, and checks each was stored in its place. */
const appendEach = async (workerd: Workerd, name: string, from: number, to: number) => {
	for (let n = from; n <= to; n++) {
		const { status, body } = await unit(name).append(workerd, n)
		expect(status, `append ${n}`).toBe(200)
		expect(body).toEqual({ stored: true, number: n })
	}
}

/** After a unit of 20 events came back (from eviction or a restart): everything it had, and it goes on at 21. */
const expectReopened = async (
	workerd: Workerd,
	name: string,
	before: { readonly head: string; readonly events: ReadonlyArray<{ id: string; n: number }> }
) => {
	const events = await unit(name).events(workerd)
	expect(events).toHaveLength(20)
	expect(events).toEqual(before.events)
	expect(await unit(name).head(workerd)).toBe(before.head)
	// A position issued before is still this unit's, and still current: the append against it is stored, as number 21.
	const next = await unit(name).append(workerd, 21, before.head)
	expect(next).toEqual({ status: 200, body: { stored: true, number: 21 } })
	expect(await unit(name).events(workerd)).toHaveLength(21)
}

describe("#223: conformance under workerd", () => {
	it.fails(
		"#223: every conformance case passes inside workerd",
		async () => {
			const [shimSqlite, shimUnit] = await Promise.all([
				shimCases("src/test/Conformance.test.ts"),
				shimCases("src/test/UnitStoreConformance.test.ts"),
			])
			await withWorkerd(async (workerd) => {
				// One subject after another: the Worker need not serve two runs at once.
				const sqlite = await conformance(workerd, "sqlite")
				const unitStore = await conformance(workerd, "unit")
				const planted = await conformance(workerd, "planted")

				// Sqlite.layer over DurableObjectSql: the cases of Conformance.test.ts, none skipped on the shim, the 5
				// that need two objects skipped in workerd, at least 150 passed.
				expectSameRun(sqlite, shimSqlite, { atLeast: 150, skipped: "none", twoObjects: 5 })
				// UnitStore.layer: the cases of UnitStoreConformance.test.ts, the sync-queue ones skipped on the shim, the
				// 2 that need two objects skipped in workerd, at least 128 passed.
				expectSameRun(unitStore, shimUnit, { atLeast: 128, skipped: "some", twoObjects: 2 })

				// A case that fails is reported with its message; one that never ends, once 10 seconds have passed.
				expect(planted.map((c) => c.title.join(" > ")).sort()).toEqual(
					["#223: planted > a case that fails", "#223: planted > a case that never ends"].sort()
				)
				const fails = planted.find((c) => c.title[1] === "a case that fails")!
				expect(fails.state).toBe("failed")
				expect(fails.message).toContain("planted: the seventh parcel is missing from the manifest")
				const hangs = planted.find((c) => c.title[1] === "a case that never ends")!
				expect(hangs.state).toBe("failed")
				expect(hangs.ms).toBeGreaterThanOrEqual(10_000)
				expect(hangs.ms).toBeLessThan(20_000)
			})
		},
		120_000
	)

	it.fails(
		"#223: the shim and workerd accept and refuse the same things",
		async () => {
			expect(probes.length).toBeGreaterThanOrEqual(25)
			// Only expression depth may be a probe the shim cannot enforce.
			for (const name of shimCannotEnforce) expect(name.startsWith("expression depth:"), name).toBe(true)

			const shim = await onShim()
			await withWorkerd(async (workerd) => {
				const { status, body } = await call(workerd, "POST", "/probes")
				expect(status).toBe(200)
				const inWorkerd = body.verdicts as ReadonlyArray<{ name: string; verdict: Verdict }>
				expect(inWorkerd.map((v) => v.name)).toEqual(probes.map((p) => p.name))

				const differing = inWorkerd.flatMap((v, i) =>
					JSON.stringify(v.verdict) === JSON.stringify(shim[i]!.verdict) || shimCannotEnforce.includes(v.name)
						? []
						: [{ name: v.name, workerd: v.verdict, shim: shim[i]!.verdict }]
				)
				expect(differing).toEqual([])

				// Both sides of every limit, as workerd itself answers: the first of each pair accepted, the second refused.
				for (const limit of ["parameters:", "statement bytes:", "value:", "row:", "expression depth:", "LIKE pattern:"]) {
					const pair = inWorkerd.filter((v) => v.name.startsWith(limit))
					expect(pair.map((v) => "refused" in v.verdict), limit).toEqual([false, true])
				}
				for (const name of ["transaction SQL: BEGIN TRANSACTION is refused", "transaction SQL: SAVEPOINT is refused", "transaction SQL: COMMIT is refused"]) {
					expect(inWorkerd.find((v) => v.name === name)!.verdict, name).toEqual({ refused: true })
				}

				// The two wide filters answer in workerd, as the memory store answers them.
				const wideInWorkerd = await call(workerd, "POST", "/wide")
				expect(wideInWorkerd.status).toBe(200)
				const expected: WideAnswers = await Effect.runPromise(wideAnswers.pipe(Effect.provide(Memory.layer(wide))))
				expect(expected.allTags!.count).toBe(200)
				expect(expected.payload60!.count).toBeGreaterThan(0)
				expect(wideInWorkerd.body).toEqual(expected)
			})
		},
		60_000
	)

	it.fails(
		"#223: a unit that hibernated opens again with everything it had",
		async () => {
			await withWorkerd(async (first, restart) => {
				// First set: the object is evicted while idle.
				await appendEach(first, "hibernates", 1, 20)
				const before = { head: await unit("hibernates").head(first), events: await unit("hibernates").events(first) }
				const instance = await unit("hibernates").instance(first)
				// Each look wakes the object, so each waits a whole idle spell first; 30 seconds at most.
				let now = instance
				for (const wait of [12_000, 12_000, 6_000]) {
					await sleep(wait)
					now = await unit("hibernates").instance(first)
					if (now !== instance) break
				}
				expect(now, "the object was evicted within 30 seconds").not.toBe(instance)
				await expectReopened(first, "hibernates", before)

				// Second set: the process stopped and started on the same disk.
				await appendEach(first, "restarts", 1, 20)
				const kept = { head: await unit("restarts").head(first), events: await unit("restarts").events(first) }
				const second = await restart()
				await expectReopened(second, "restarts", kept)
			})
		},
		90_000
	)

	it.fails(
		"#223: of many requests on one context exactly one is stored",
		async () => {
			await withWorkerd(async (workerd) => {
				// 20 appends at once against the same position.
				const race = unit("race")
				await appendEach(workerd, "race", 1, 3)
				const at = await race.head(workerd)
				const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => race.append(workerd, 100 + i, at)))
				const stored = answers.filter((a) => a.status === 200)
				expect(stored).toHaveLength(1)
				expect(stored[0]!.body).toEqual({ stored: true, number: 4 })
				const refused = answers.filter((a) => a.status !== 200)
				expect(refused).toHaveLength(19)
				for (const answer of refused) expect(answer).toEqual({ status: 409, body: { error: "ContextChanged" } })
				expect(await race.events(workerd)).toHaveLength(4)

				// 200 appends at once with no context: all stored, numbered 1 to 200.
				const crowd = unit("crowd")
				const all = await Promise.all(Array.from({ length: 200 }, (_, i) => crowd.append(workerd, 1_000 + i)))
				expect(all.map((a) => a.status)).toEqual(Array.from({ length: 200 }, () => 200))
				const numbers = all.map((a) => a.body.number as number).sort((x, y) => x - y)
				expect(numbers).toEqual(Array.from({ length: 200 }, (_, i) => i + 1))
				const events = await crowd.events(workerd)
				expect(events).toHaveLength(200)
				expect(new Set(events.map((e) => e.n)).size).toBe(200)
			})
		},
		60_000
	)
})
