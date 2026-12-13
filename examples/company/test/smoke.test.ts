// DEP01, done when: on the deployed Worker (Cloudflare, over Neon through Hyperdrive), a command and a query run
// through the generated HTTP client (`Api.clientHttp`) and through an MCP client (`McpClient`). The deploy is
// `.github/workflows/deploy-smoke.yml`'s; this test only reaches its URL, so it runs only when given one:
// `GES_SMOKE_URL=https://… pnpm exec vitest run test/smoke.test.ts`. It also prints each call's time from the
// runner, end to end through the Worker and Hyperdrive (DR-19's evidence, beside `test/round-trips.test.ts`).
import { Effect } from "effect"
import { McpClient, McpProtocol } from "effect/ai"
import type { McpSchema } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { Api } from "graph-eventstore-api"
import { describe, expect, it } from "vitest"
import { CompanyApi } from "../src/Company.ts"

const url = process.env["GES_SMOKE_URL"]

/** Each package's ref is unique to the run, so a re-run against the same database still starts empty. */
const run = Date.now().toString(36)

/** The time of `effect`, logged under `label`. */
const timed = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const start = performance.now()
		const result = yield* effect
		console.log(`[smoke] ${label}: ${(performance.now() - start).toFixed(0)} ms`)
		return result
	})

describe.skipIf(url === undefined)(`the deployed Worker${url === undefined ? " (skipped: set GES_SMOKE_URL)" : ""}`, () => {
	const base = url!

	const runPromise = <A>(effect: Effect.Effect<A, unknown, any>) =>
		Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(FetchHttpClient.layer)) as Effect.Effect<A>)

	/** A tool result's first text block, parsed as JSON. */
	const jsonOf = (result: McpSchema.CallToolResult): any => {
		const [first] = result.content
		return first?.type === "text" ? JSON.parse(first.text) : undefined
	}

	it("the generated HTTP client and an MCP client run a command and a query on the deployed Worker", async () => {
		const viaHttp = await runPromise(
			Effect.gen(function* () {
				const client = yield* Api.clientHttp(CompanyApi, { baseUrl: base, headers: { "x-courier": "Ada" } })
				const depot = (yield* timed("http DepotOpened (append)", client.DepotOpened({ name: "Cairo East", city: "Cairo" })))
					.ids.depotOpened
				const courier = (yield* timed("http CourierOnboarded (append)", client.CourierOnboarded({ depot, name: "Ada" })))
					.ids.courierOnboarded
				const pkg = (yield* timed("http PackageRegistered (append)", client.PackageRegistered({ ref: `PKG-${run}` })))
					.ids.packageRegistered
				const assignment = (yield* timed(
					"http AssignPackage (requirement)",
					client.AssignPackage({ package: pkg, courier })
				)).ids.assignment
				const shift = (yield* timed(
					"http ShiftStarted (append)",
					client.ShiftStarted({ courier, day: "2026-12-12", everySeconds: 30 })
				)).ids.shiftStarted
				const scan = yield* timed("http ScanPackage (append)", client.ScanPackage({ assignment, shift, at: "Cairo" }))
				const scans = yield* timed("http Scans (query)", client.Scans({ pkg }))
				return { pkg, assignment, shift, scan: scan.ids.scan, scans: scans.value }
			})
		)
		expect(viaHttp.scans).toEqual([{ id: viaHttp.scan, at: "Cairo", by: "Ada" }])
		console.log("[smoke] http client: command and query green")

		const viaMcp = await runPromise(
			Effect.gen(function* () {
				const transport = yield* McpClient.http({
					url: new URL("/mcp", base).toString(),
					// The stateless revision: a deployed Worker runs in many isolates, and a request may reach one that never
					// saw the session a stateful revision (2025-11-25 and older) opened (DEP01's second run: "MCP session
					// expired"). Under `alchemy dev`'s single workerd the stateful revisions work (`test/dev.test.ts`).
					protocol: McpProtocol.v2026_07_28,
					headers: { "x-courier": "Grace" },
				})
				const client = yield* McpClient.make({ name: "smoke.test", version: "0.0.0" }).pipe(
					Effect.provideService(McpClient.Transport, transport)
				)
				const tools = yield* client.listTools()
				const call = (name: string, args: Record<string, unknown>) =>
					timed(`mcp ${name}`, client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args }))
				const scan = yield* call("ScanPackage", { assignment: viaHttp.assignment, shift: viaHttp.shift, at: "Giza" })
				const scans = yield* call("Scans", { pkg: viaHttp.pkg })
				return { scan: jsonOf(scan).ids.scan as string, scans: jsonOf(scans).value }
			})
		)
		expect(viaMcp.scans).toEqual([
			{ id: viaHttp.scan, at: "Cairo", by: "Ada" },
			{ id: viaMcp.scan, at: "Giza", by: "Grace" },
		])
		console.log("[smoke] mcp client: command and query green")
	}, 120_000)
})
