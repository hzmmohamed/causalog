// The deployed benchmark: the site's pages timed over the network against a deployed Worker, 20 times each, into
// `results/stage-<n>/deployed.json`. The pages' own cost chips are the in-Worker numbers; these add the network.
// It runs only against a deploy: `GES_QA_URL=https://… QA_STAGE=1 pnpm test deployed`.
import { mkdirSync, writeFileSync } from "node:fs"
import { cpus, release, type } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { percentile } from "../bench/stats.ts"

const base = process.env["GES_QA_URL"]
const stage = Number(process.env["QA_STAGE"] ?? "1")
const RUNS = 20

/** The first link of `html` under `prefix` (`/q/`, `/tags/`, `/users/`). */
const firstLink = (html: string, prefix: string): string | undefined => new RegExp(`href="(${prefix}[^"]+)"`).exec(html)?.[1]

const timeOf = async (path: string) => {
	const t0 = performance.now()
	const response = await fetch(new URL(path, base))
	await response.text()
	return { ms: performance.now() - t0, status: response.status }
}

describe.skipIf(base === undefined)(`the deployed site${base === undefined ? " (skipped: set GES_QA_URL)" : ""}`, () => {
	it("times its pages over the network", async () => {
		const home = await (await fetch(new URL("/", base))).text()
		const question = firstLink(home, "/q/")
		const tag = firstLink(home, "/tags/")
		const user = question === undefined ? undefined : firstLink(await (await fetch(new URL(question, base))).text(), "/users/")
		const pages = { home: "/", question, tag, user }
		const rows = []
		for (const [page, path] of Object.entries(pages)) {
			if (path === undefined) continue
			const samples = []
			for (let i = 0; i < RUNS; i++) samples.push(await timeOf(path))
			expect(samples.every((s) => s.status === 200), path).toBe(true)
			const times = samples.map((s) => s.ms)
			rows.push({ page, path, runs: RUNS, first: times[0], p50: percentile(times, 0.5), p99: percentile(times, 0.99) })
		}
		const out = join("results", `stage-${stage}`)
		mkdirSync(out, { recursive: true })
		const client = { os: `${type()} ${release()}`, cpus: `${cpus().length}× ${cpus()[0]?.model.trim() ?? "?"}`, node: process.version }
		writeFileSync(join(out, "deployed.json"), `${JSON.stringify({ url: base, stage, at: new Date().toISOString(), client, rows }, null, 2)}\n`)
		expect(rows.length).toBe(4)
	}, 300_000)
})
