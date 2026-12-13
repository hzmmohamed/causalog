// docs-site/guide/deploying.md: the page's Alchemy commands are the ones the deploy workflow runs (DEP01, PR97); its
// `Config` table names every variable the code reads; and, with a Postgres (`GES_PG_URL`), the path without
// Alchemy runs as the page says: `node src/migrate.ts`, then `node src/server.ts`, then a command and a query over
// HTTP.
import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

const here = join(import.meta.dirname, "..")
const root = join(here, "..", "..")
const page = readFileSync(join(root, "docs-site", "guide", "deploying.md"), "utf8")
const workflow = readFileSync(join(root, ".github", "workflows", "deploy-smoke.yml"), "utf8")

/** The `alchemy …` commands run by `pnpm exec` (the workflow's steps, the page's shell blocks), with their flags. */
const alchemyCommands = (text: string) =>
	[...text.matchAll(/pnpm exec alchemy (deploy|destroy)\b([^\n#]*)/g)].map((m) => `alchemy ${m[1]}${m[2]!.includes("--stage") ? " --stage" : ""}${m[2]!.includes("--yes") ? " --yes" : ""}`)

describe("deploying", () => {
	it("with Alchemy: deploys and destroys as the deploy workflow does", () => {
		const onPage = new Set(alchemyCommands(page))
		const inWorkflow = new Set(alchemyCommands(workflow))
		for (const command of inWorkflow) expect(onPage, command).toContain(command)
		expect(page).toContain("GES_DATABASE_URL")
		expect(workflow).toContain("GES_DATABASE_URL")
		// The page shows the stack and the Worker the workflow deploys.
		expect(page).toContain("examples/company/alchemy.run.ts")
		expect(page).toContain("examples/company/src/Api.ts")
	})

	it("without Alchemy: the Config table names every variable the code reads", () => {
		const read = new Set(
			readdirSync(join(here, "src")).flatMap((file) =>
				[...readFileSync(join(here, "src", file), "utf8").matchAll(/Config\.\w+\("([A-Z_]+)"\)/g)].map((m) => m[1]!)
			)
		)
		const table = page.slice(page.indexOf("| Variable |"))
		const named = new Set([...table.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]!))
		expect([...named].sort()).toEqual([...read].sort())
	})

	const url = process.env["GES_PG_URL"]
	describe.skipIf(url === undefined)("without Alchemy, on Postgres", () => {
		let server: ChildProcess | undefined
		afterAll(() => {
			server?.kill()
		})

		it("migrates, serves, and answers over HTTP", async () => {
			const env = { ...process.env, DATABASE_URL: url! }
			const migrated = spawnSync(process.execPath, ["src/migrate.ts"], { cwd: here, env, encoding: "utf8" })
			expect(migrated.stderr).toBe("")
			expect(migrated.stdout).toContain("store schema applied to library_events")

			const port = await freePort()
			server = spawn(process.execPath, ["src/server.ts"], { cwd: here, env: { ...env, PORT: String(port) }, stdio: ["ignore", "ignore", "inherit"] })
			const base = `http://localhost:${port}`
			await waitFor(base)

			const post = async (path: string, body: unknown) => {
				const response = await fetch(`${base}${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				})
				return { status: response.status, body: (await response.json()) as any }
			}
			// A fresh ISBN per run: the database outlives the test.
			const isbn = `test-${Date.now()}`
			const book = (await post("/commands/BookAdded", { title: "Seeing Like a State", isbn })).body.ids.bookAdded
			const member = (await post("/commands/MemberRegistered", { name: `Mary ${isbn}` })).body.ids.memberRegistered
			const loan = await post("/commands/LoanBook", { book, member, day: "2026-12-14" })
			expect(loan.status).toBe(200)
			const loans = await post("/queries/LoansOfMember", { member })
			expect(loans.body.value).toEqual([{ loan: loan.body.ids.loan, book }])
		}, 60_000)
	})
})

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer()
		probe.once("error", reject)
		probe.listen(0, () => {
			const address = probe.address()
			probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
		})
	})

const waitFor = async (base: string) => {
	for (let i = 0; i < 100; i++) {
		const ok = await fetch(`${base}/openapi.json`).then((r) => r.ok, () => false)
		if (ok) return
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	throw new Error(`no server at ${base}`)
}
