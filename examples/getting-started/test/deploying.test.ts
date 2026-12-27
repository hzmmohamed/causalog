// docs-site/guide/deploying.md: the page's Alchemy commands are the ones the deploy workflow runs (DEP01, PR97); its
// `Config` table names every variable the code reads; and, with a Postgres (`GES_PG_URL`), the path without
// Alchemy runs as the page says: `node src/migrate.ts`, then `node src/server.ts`, then a command and a query over
// HTTP.
import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { Effect } from "effect"
import { McpClient, McpProtocol } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { Api } from "@causalog/api"

import { LibraryApi, memoryHandler } from "../src/api.ts"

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
	// Each case runs `migrate.ts` as a child process (twice in one), which takes seconds on a CI runner.
	describe.skipIf(url === undefined)("without Alchemy, on Postgres", { timeout: 30_000 }, () => {
		let server: ChildProcess | undefined
		afterAll(() => {
			server?.kill()
		})

		/** Runs `node src/migrate.ts` with `env` over the test's environment. */
		const migrate = (env: Record<string, string | undefined>) => {
			const run = spawnSync(process.execPath, ["src/migrate.ts"], { cwd: here, env: { ...process.env, ...env }, encoding: "utf8" })
			return { status: run.status, stdout: run.stdout, stderr: run.stderr }
		}
		/** A path in a fresh directory, where no manifest is kept yet. */
		const freshPath = () => join(mkdtempSync(join(tmpdir(), "getting-started-deploy-")), "manifest.json")
		const readManifest = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { version: number; registry: { description: Record<string, { revision: number }> } }
		/** A database no deploy reaches: a gate that refuses first never opens it. */
		const unreachable = "postgres://nobody:none@127.0.0.1:1/none"

		it("refuses to deploy without DEPLOYED_MANIFEST", () => {
			const { DEPLOYED_MANIFEST: _, ...rest } = process.env
			const run = spawnSync(process.execPath, ["src/migrate.ts"], { cwd: here, env: { ...rest, DATABASE_URL: url! }, encoding: "utf8" })
			expect(run.status).not.toBe(0)
			expect(run.stderr).toContain("DEPLOYED_MANIFEST is not set")
			expect(run.stdout).not.toContain("store schema applied")
		})

		it("writes a version 2 manifest on a first deploy, then passes a second against it", () => {
			const path = freshPath()
			const first = migrate({ DATABASE_URL: url!, DEPLOYED_MANIFEST: path })
			expect(first.stderr).toBe("")
			expect(first.stdout).toContain("store schema applied to library_events")
			const written = readManifest(path)
			expect(written.version).toBe(2)
			expect(written.registry.description["BookAdded"]).toBeDefined()

			const second = migrate({ DATABASE_URL: url!, DEPLOYED_MANIFEST: path })
			expect(second.stderr).toBe("")
			expect(second.stdout).toContain("store schema applied to library_events")
			expect(readManifest(path)).toEqual(written)
		})

		it("fails with GateFailed before the schema is applied when the kept manifest's registry is ahead", () => {
			const path = freshPath()
			expect(migrate({ DATABASE_URL: url!, DEPLOYED_MANIFEST: path }).status).toBe(0)
			const ahead = readManifest(path)
			ahead.registry.description["BookAdded"]!.revision = 5
			const text = `${JSON.stringify(ahead)}\n`
			writeFileSync(path, text)

			// Over a database no deploy reaches: the gate refuses before anything opens it.
			const refused = migrate({ DATABASE_URL: unreachable, DEPLOYED_MANIFEST: path })
			expect(refused.status).not.toBe(0)
			expect(refused.stderr).toContain("DeployRefused")
			expect(refused.stderr).toContain("BookAdded")
			expect(refused.stdout).not.toContain("store schema applied")
			expect(readFileSync(path, "utf8")).toBe(text)
		})

		it("refuses a version 1 manifest with a readable message", () => {
			const path = freshPath()
			const v1 = { version: 1, model: "Library", registry: { fingerprint: "bciq-old" }, store: { table: "library_events", ddlHash: "x", layout: 8, syncTable: false }, queries: [] }
			writeFileSync(path, JSON.stringify(v1))
			const refused = migrate({ DATABASE_URL: unreachable, DEPLOYED_MANIFEST: path })
			expect(refused.status).not.toBe(0)
			expect(refused.stderr).toContain("holds a version 1 manifest, and this build reads version 2")
			expect(refused.stderr).not.toContain("SchemaError")
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(v1)
		})

		it("migrates, serves, and answers over HTTP", async () => {
			const env = { ...process.env, DATABASE_URL: url!, DEPLOYED_MANIFEST: freshPath() }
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

describe("#498: one fetch for every surface", () => {
	// The page's one fetch (`deploying.md`, a host that takes a web `fetch`): the Api's HTTP, RPC and MCP surfaces.
	it.fails("#498: the guide's one fetch serves RPC and MCP beside HTTP", async () => {
		const handler = memoryHandler()
		let disposed = false
		try {
			const fetch = ((input: string | URL | Request, init?: RequestInit) =>
				handler.fetch(new Request(input, init))) as typeof globalThis.fetch
			const baseUrl = "http://localhost"
			expect((await fetch(`${baseUrl}/openapi.json`)).status).toBe(200)
			const added = await fetch(`${baseUrl}/commands/BookAdded`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Metis", isbn: "978-0" }),
			})
			expect(added.status).toBe(200)
			const book = ((await added.json()) as { ids: { bookAdded: string } }).ids.bookAdded

			const { loans, tools } = await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* Api.clientHttp(LibraryApi, { baseUrl, fetch })
					const loans = (yield* client.LoansOfBook({ book: book as never })).value
					const transport = yield* McpClient.http({ url: `${baseUrl}/mcp`, protocol: McpProtocol.v2025_11_25 })
					const mcp = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
						Effect.provideService(McpClient.Transport, transport)
					)
					return { loans, tools: (yield* mcp.listTools()).map((tool) => tool.name) }
				}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))
			)
			expect(loans).toEqual([])
			expect(tools).toEqual(expect.arrayContaining(["LoanBook", "LoansOfMember"]))
			disposed = true
			await expect(handler.dispose()).resolves.toBeUndefined()
		} finally {
			if (!disposed) await handler.dispose()
		}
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
