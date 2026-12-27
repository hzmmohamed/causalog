// Under `alchemy dev`, the Worker serves the site's pages and the Api's queries on one `fetch`, over compose.yaml's
// Postgres 16 (the stack's `dev` origin), and serves no command. It starts workerd, so it runs only when asked:
// `GES_ALCHEMY_DEV=1 pnpm test` with `docker compose up -d` at the repository root. Its setup imports the fixtures
// into that Postgres through the stage runner, as the README's local run does.
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runStage } from "../src/run/Run.ts"
import { devUrl } from "../src/worker/Db.ts"
import { fixtures } from "./support/store.ts"

const enabled = process.env["GES_ALCHEMY_DEV"] === "1"

/** Starts `alchemy dev` in this example and answers the Worker's URL once it is ready. */
const alchemyDev = (): Promise<{ readonly child: ChildProcess; readonly url: string; readonly log: () => string }> =>
	new Promise((resolve, reject) => {
		const cwd = join(dirname(fileURLToPath(import.meta.url)), "..")
		const child = spawn("pnpm", ["exec", "alchemy", "dev"], {
			cwd,
			// Its own process group, so the teardown stops workerd too. No telemetry from a test run.
			detached: true,
			env: { ...process.env, CI: "1", DO_NOT_TRACK: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		})
		let output = ""
		const timer = setTimeout(() => reject(new Error(`alchemy dev not ready after 180 s:\n${output}`)), 180_000)
		const onData = (chunk: Buffer) => {
			output += chunk.toString()
			const ready = /\[Site\] ready at (http:\/\/\S+)/.exec(output)
			if (ready !== null) {
				clearTimeout(timer)
				resolve({ child, url: ready[1]!, log: () => output })
			}
		}
		child.stdout!.on("data", onData)
		child.stderr!.on("data", onData)
		child.on("exit", (code) => {
			clearTimeout(timer)
			reject(new Error(`alchemy dev exited (${code}):\n${output}`))
		})
	})

describe.skipIf(!enabled)(`the Worker under alchemy dev${enabled ? "" : " (skipped: set GES_ALCHEMY_DEV=1)"}`, () => {
	let dev: Awaited<ReturnType<typeof alchemyDev>>

	beforeAll(async () => {
		await Effect.runPromise(
			runStage({ stage: 1, site: fixtures, store: "postgres", cutoff: "2030-01-01T00:00:00.000Z", fresh: true, pgUrl: devUrl, dataDir: mkdtempSync(join(tmpdir(), "qa-dev-")) })
		)
		dev = await alchemyDev()
	}, 240_000)

	// Ctrl+C, as a developer stops it: alchemy dev tears its stack down, workerd included.
	afterAll(async () => {
		const pid = dev?.child.pid
		if (pid === undefined || dev.child.exitCode !== null) return
		const exited = new Promise<void>((resolve) => dev.child.once("exit", () => resolve()))
		process.kill(-pid, "SIGINT")
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))])
		if (dev.child.exitCode === null) process.kill(-pid, "SIGKILL")
	}, 60_000)

	const post = (path: string, body: unknown) =>
		fetch(new URL(path, dev.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

	it("GET / answers the home page with the stage badge", async () => {
		const response = await fetch(new URL("/", dev.url))
		expect(response.status).toBe(200)
		expect(await response.text()).toContain("Stage 1 of 6 · questions and answers")
	})

	it("GET /q/10 answers the question's thread", async () => {
		const response = await fetch(new URL("/q/10", dev.url))
		expect(response.status).toBe(200)
		const html = await response.text()
		expect(html).toContain("How fine should I grind for a moka pot?")
		expect(html).toContain("2 answers")
	})

	it("POST /queries/NewestQuestions answers", async () => {
		const response = await post("/queries/NewestQuestions", {})
		expect(response.status).toBe(200)
		const body = (await response.json()) as { readonly value: ReadonlyArray<{ readonly seId: number }> }
		expect(body.value.map((q) => q.seId).sort()).toEqual([10, 20, 30])
	})

	it("POST /commands/ImportUser answers 404: no command is served", async () => {
		const response = await post("/commands/ImportUser", { seId: 99, displayName: "x", at: "2016-01-01T00:00:00.000Z" })
		expect(response.status).toBe(404)
	})
})
