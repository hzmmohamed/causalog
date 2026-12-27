// #498 (API G4b): one `Api` namespace. `Api.layerHttp`, `Api.layerRpc` and `Api.layerMcp` are the three surfaces
// on a host's router, `Api.layer` all three, `Api.toWebHandler` one fetch for all three; the proposal flow is
// `Api.confirm` and `Api.Proposals`; the root has no `Http` or `Ai` namespace, and no caller serves through them.
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { McpClient, McpProtocol } from "effect/ai"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { Actor, EventStore, Model } from "causalog"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { AddBook, JoinLibrary, library, LibraryActor, libraryRegistry, LoanBook, LoansOf, Titles } from "./fixture.js"

import type { McpSchema } from "effect/ai"

const memberFromHeader: Api.RequestContext<Actor.Identifier> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, Actor.test({ name: headers["x-member"] ?? "nobody" })))

/** The file's Api: the library's three commands and two queries, its actor read from the `x-member` header. */
const api = Api.withRequestContext(
	Api.make(library, {
		expose: { commands: [AddBook, LoanBook, JoinLibrary], queries: [LoansOf, Titles] },
	}),
	memberFromHeader
)

const fiveTools = ["AddBook", "LoanBook", "JoinLibrary", "LoansOf", "Titles"]
const baseUrl = "http://library.test"

/** A web handler as a `fetch`, with its `dispose`. */
interface Web {
	readonly fetch: typeof globalThis.fetch
	readonly dispose: () => Promise<void>
}

/** A fetch over a handler that takes a `Request`. */
const fetchOf = (handler: (request: Request) => Promise<Response>): typeof globalThis.fetch =>
	((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof globalThis.fetch

/** A router holding `routes`, their services from `services` (a memory store unless given), disposed with the scope. */
const served = (
	routes: Layer.Layer<never, unknown, unknown>,
	services: Layer.Layer<any, unknown, never> = Memory.layer(libraryRegistry)
) =>
	Effect.gen(function* () {
		const web = HttpRouter.toWebHandler(
			(routes as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
				Layer.provide(services as unknown as Layer.Layer<never>)
			),
			{ disableLogger: true }
		)
		yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
		return { fetch: fetchOf(web.handler), dispose: web.dispose } satisfies Web
	})

/** The status and JSON body of a request to `fetch` (a body only for POST). */
const call = (fetch: typeof globalThis.fetch, method: "GET" | "POST", path: string, body?: unknown) =>
	Effect.promise(async () => {
		const response = await fetch(`${baseUrl}${path}`, {
			method,
			headers: { "content-type": "application/json" },
			...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
		})
		const text = await response.text()
		let json: any
		try {
			json = JSON.parse(text)
		} catch {
			json = undefined
		}
		return { status: response.status, body: json }
	})

/** An MCP client over HTTP at `path` of `fetch`, sending `headers` with each call. */
const mcpClient = (fetch: typeof globalThis.fetch, path: string, headers: Record<string, string> = {}) =>
	Effect.gen(function* () {
		const transport = yield* McpClient.http({ url: `${baseUrl}${path}`, protocol: McpProtocol.v2025_11_25, headers })
		const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
			Effect.provideService(McpClient.Transport, transport)
		)
		const tools = yield* client.listTools()
		const callTool = (name: string, args: Record<string, unknown>) =>
			client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args })
		return { tools: tools.map((tool) => tool.name), callTool }
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))

/** The value of a tool's answer to a query (`{ value, frontier }`). */
const valueOf = (result: McpSchema.CallToolResult): unknown => (result.structuredContent as { value: unknown }).value

/** The titles the RPC client over `fetch` answers. */
const rpcTitles = (fetch: typeof globalThis.fetch) =>
	Effect.gen(function* () {
		const client = yield* Api.clientHttp(api, { baseUrl, fetch })
		return (yield* client.Titles({})).value
	})

const { Filter } = Model.kit(libraryRegistry)

const count = (tag: "BookLoaned" | "MemberRegistered") =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.count(Filter.tag(tag))
	})

/** The stored event of id `id`. */
const stored = (id: string) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.getById(id as never)
	})

/** A proposal as a tool answers it. */
interface Proposed {
	readonly proposal: {
		readonly id: string
		readonly command: string
		readonly plan: { readonly events: ReadonlyArray<{ readonly tag: string }> }
	}
}

describe("#498: the Api's three surfaces in one namespace", () => {
	it.effect.fails("#498: Api.layerHttp serves the HTTP endpoints and /openapi.json, and /rpc only beside Api.layerRpc", () =>
		Effect.gen(function* () {
			const http = yield* served(Api.layerHttp(api))
			const document = yield* call(http.fetch, "GET", "/openapi.json")
			expect(document.status).toBe(200)
			expect(Object.keys(document.body.paths)).toEqual(expect.arrayContaining(["/commands/AddBook", "/queries/Titles"]))
			expect((yield* call(http.fetch, "POST", "/commands/AddBook", { title: "Metis", member: "Mary" })).status).toBe(200)
			expect((yield* call(http.fetch, "POST", "/queries/Titles", {})).body.value).toEqual(["Metis"])
			expect((yield* call(http.fetch, "POST", "/rpc")).status).toBe(404)
			expect((yield* call(http.fetch, "POST", "/mcp")).status).toBe(404)

			// Second set: beside Api.layerRpc, the RPC client is served too, over the same store.
			// @ts-expect-error #498: not built yet
			const both = yield* served(Layer.mergeAll(Api.layerHttp(api), Api.layerRpc(api)))
			expect((yield* call(both.fetch, "POST", "/commands/AddBook", { title: "Metis", member: "Mary" })).status).toBe(200)
			expect(yield* rpcTitles(both.fetch)).toEqual(["Metis"])
			expect((yield* call(both.fetch, "POST", "/mcp")).status).toBe(404)
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#498: Api.layerMcp serves the tools at /mcp, and nothing else", () =>
		Effect.gen(function* () {
			// @ts-expect-error #498: not built yet
			const mcp = yield* served(Api.layerMcp(api))
			const client = yield* mcpClient(mcp.fetch, "/mcp")
			expect(client.tools).toEqual(fiveTools)
			yield* client.callTool("AddBook", { title: "Metis", member: "Mary" })
			expect(valueOf(yield* client.callTool("Titles", {}))).toEqual(["Metis"])
			expect((yield* call(mcp.fetch, "GET", "/openapi.json")).status).toBe(404)
			expect((yield* call(mcp.fetch, "POST", "/rpc")).status).toBe(404)

			// Second set: at another path, and not at /mcp.
			// @ts-expect-error #498: not built yet
			const agents = yield* served(Api.layerMcp(api, { path: "/agents" }))
			expect((yield* mcpClient(agents.fetch, "/agents")).tools).toEqual(fiveTools)
			expect((yield* call(agents.fetch, "POST", "/mcp")).status).toBe(404)
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#498: Api.layer serves the three surfaces over one store, and each can be turned off", () =>
		Effect.gen(function* () {
			// @ts-expect-error #498: not built yet
			const all = yield* served(Api.layer(api))
			expect((yield* call(all.fetch, "GET", "/openapi.json")).status).toBe(200)
			expect((yield* call(all.fetch, "POST", "/commands/AddBook", { title: "Metis", member: "Mary" })).status).toBe(200)
			expect(yield* rpcTitles(all.fetch)).toEqual(["Metis"])
			const client = yield* mcpClient(all.fetch, "/mcp")
			expect(valueOf(yield* client.callTool("Titles", {}))).toEqual(["Metis"])

			// HTTP alone.
			// @ts-expect-error #498: not built yet
			const httpOnly = yield* served(Api.layer(api, { rpc: false, mcp: false }))
			expect((yield* call(httpOnly.fetch, "GET", "/openapi.json")).status).toBe(200)
			expect((yield* call(httpOnly.fetch, "POST", "/rpc")).status).toBe(404)
			expect((yield* call(httpOnly.fetch, "POST", "/mcp")).status).toBe(404)

			// RPC and MCP without HTTP.
			// @ts-expect-error #498: not built yet
			const noHttp = yield* served(Api.layer(api, { http: false }))
			expect((yield* call(noHttp.fetch, "GET", "/openapi.json")).status).toBe(404)
			expect((yield* call(noHttp.fetch, "POST", "/commands/AddBook", { title: "Metis", member: "Mary" })).status).toBe(404)
			expect(yield* rpcTitles(noHttp.fetch)).toEqual([])
			expect((yield* mcpClient(noHttp.fetch, "/mcp")).tools).toEqual(fiveTools)
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#498: Api.toWebHandler is one fetch for HTTP, RPC and MCP", () =>
		Effect.gen(function* () {
			const handler = Api.toWebHandler(api, Memory.layer(libraryRegistry))
			const fetch = fetchOf(handler.fetch)
			expect((yield* call(fetch, "GET", "/openapi.json")).status).toBe(200)
			expect((yield* call(fetch, "POST", "/commands/AddBook", { title: "Metis", member: "Mary" })).status).toBe(200)
			expect(yield* rpcTitles(fetch)).toEqual(["Metis"])
			expect((yield* mcpClient(fetch, "/mcp")).tools).toEqual(fiveTools)
			yield* Effect.promise(() => expect(handler.dispose()).resolves.toBeUndefined())

			// Second set: MCP turned off.
			// @ts-expect-error #498: not built yet
			const noMcp = Api.toWebHandler(api, Memory.layer(libraryRegistry), { mcp: false })
			const noMcpFetch = fetchOf(noMcp.fetch)
			expect((yield* call(noMcpFetch, "POST", "/mcp")).status).toBe(404)
			expect((yield* call(noMcpFetch, "GET", "/openapi.json")).status).toBe(200)
			yield* Effect.promise(() => expect(noMcp.dispose()).resolves.toBeUndefined())
		}).pipe(Effect.scoped)
	)
})

describe("#498: the proposal flow in the Api namespace", () => {
	it.effect.fails("#498: an agent's proposal is confirmed through the Api namespace", () =>
		Effect.gen(function* () {
			// One store and one proposal store, given both to the router and to Api.confirm.
			// @ts-expect-error #498: not built yet
			const proposals: Layer.Layer<Api.Proposals> = Api.Proposals.layerMemory
			const context = yield* Layer.build(Layer.mergeAll(Memory.layer(libraryRegistry), proposals))
			// @ts-expect-error #498: not built yet
			const web = yield* served(Api.layerMcp(api, { tools: { confirm: ["LoanBook"] } }), Layer.succeedContext(context))
			const client = yield* mcpClient(web.fetch, "/mcp", { "x-member": "Ada" })
			const added = yield* client.callTool("AddBook", { title: "Metis", member: "Mary" })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			const proposed = yield* client.callTool("LoanBook", ids)
			const { proposal } = proposed.structuredContent as Proposed
			expect(proposal.command).toBe("LoanBook")
			expect(proposal.plan.events.map((event) => event.tag)).toEqual(["BookLoaned"])
			expect(yield* count("BookLoaned").pipe(Effect.provide(context))).toBe(0)

			// @ts-expect-error #498: not built yet
			const confirmLoan: Effect.Effect<unknown, unknown> = Api.confirm(api, proposal.id).pipe(Effect.provide(context))
			const ran = (yield* confirmLoan) as { ids: Record<string, string> }
			expect(Object.keys(ran.ids)).toEqual(["loan"])
			expect(yield* count("BookLoaned").pipe(Effect.provide(context))).toBe(1)
			const again = yield* Effect.flip(confirmLoan)
			// @ts-expect-error #498: not built yet
			expect(again).toBeInstanceOf(Api.ProposalNotFound)
			expect((again as { id: string }).id).toBe(proposal.id)

			// Second set: every command confirmed, and the confirm's own headers name who runs it.
			const everything = yield* Layer.build(Layer.mergeAll(Memory.layer(libraryRegistry), proposals))
			// @ts-expect-error #498: not built yet
			const allWeb = yield* served(Api.layerMcp(api, { tools: { confirm: "all" } }), Layer.succeedContext(everything))
			const allClient = yield* mcpClient(allWeb.fetch, "/mcp", { "x-member": "Ada" })
			const joined = (yield* allClient.callTool("JoinLibrary", {})).structuredContent as Proposed
			expect(joined.proposal.command).toBe("JoinLibrary")
			expect(yield* count("MemberRegistered").pipe(Effect.provide(everything))).toBe(0)
			// @ts-expect-error #498: not built yet
			const confirmJoin: Effect.Effect<unknown, unknown> = Api.confirm(api, joined.proposal.id, { headers: { "x-member": "Ada" } }).pipe(Effect.provide(everything))
			const confirmed = (yield* confirmJoin) as { ids: { member: string } }
			expect(yield* count("MemberRegistered").pipe(Effect.provide(everything))).toBe(1)
			const member = yield* stored(confirmed.ids.member).pipe(Effect.provide(everything))
			expect(member.tag).toBe("MemberRegistered")
			expect(member.payload).toEqual({ name: "Ada" })

			// @ts-expect-error #498: not built yet
			expect(Api.PROPOSAL_TTL_MILLIS).toBe(1_800_000)
			// @ts-expect-error #498: not built yet
			expect(Api.Proposals.key).not.toContain("/Ai/")
		}).pipe(Effect.scoped)
	)
})

describe("#498: one namespace at the root", () => {
	it.fails("#498: the root exports one Api namespace, without the Http and Ai namespaces or the tool-building parts", async () => {
		const root = await import("../index.js")
		const rootKeys = Object.keys(root)
		expect(rootKeys).toContain("Api")
		expect(rootKeys).not.toContain("Http")
		expect(rootKeys).not.toContain("Ai")
		const keys = Object.keys(root.Api)
		expect(keys).toEqual(
			expect.arrayContaining([
				"make",
				"withRequestContext",
				"withAuthentication",
				"authenticated",
				"clientHttp",
				"clientInProcess",
				"layerHttp",
				"layerRpc",
				"layerMcp",
				"layer",
				"toWebHandler",
				"openApi",
				"toHttpApi",
				"toToolkit",
				"layerToolkit",
				"confirm",
				"Proposals",
				"ProposalNotFound",
				"PROPOSAL_TTL_MILLIS",
				"OperationUnknown",
			])
		)
		for (const gone of [
			"toMcp",
			"mcpTools",
			"toolkitHandlers",
			"FindOperations",
			"RunOperation",
			"FIND_LIMIT",
			"runOperationFailure",
			"defaultPath",
		])
			expect(keys, gone).not.toContain(gone)
		// @ts-expect-error #498: not built yet
		expect(root.Api.openApiPath).toBe("/openapi.json")
		// @ts-expect-error #498: not built yet
		expect(root.Api.rpcPath).toBe("/rpc")
		// @ts-expect-error #498: not built yet
		expect(root.Api.mcpPath).toBe("/mcp")
	})
})

/** The repository's root. */
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/**
 * A line that serves or names the `Http` or `Ai` namespace: `Http.x`, `Ai.x`, an import of either, `` `Ai` ``. A
 * module's path or file name (`./Ai.js`, `Ai.test.ts`) is not the namespace.
 */
const namesHttpOrAi = (line: string): boolean =>
	/(?<![\w.$/])(?:Http|Ai)\.(?!(?:test|types|ts|js)\b)\w/.test(line) ||
	/\bimport\s+(?:type\s+)?\{[^}]*\b(?:Http|Ai)\b[^}]*\}\s*from\s*["']@causalog\/api["']/.test(line) ||
	/`(?:Http|Ai)`/.test(line)

/** The old names of the Api's types, as words. */
const oldTypeName = /\bApi\.Requirements\b|\bServeRequirements\b|\bConfirmError\b/

const isTestFile = (path: string): boolean => /\.test(?:\.types)?\.ts$/.test(path) || /\/test\//.test(path)

/** What ships, or is copied or read by a user: sources, READMEs, AGENTS.md, the template, the examples, the guide. */
const shipped = (path: string): boolean =>
	(/^packages\/[^/]+\/src\//.test(path) && !isTestFile(path)) ||
	/^packages\/[^/]+\/(?:README|AGENTS)\.md$/.test(path) ||
	path.startsWith("packages/create-causalog/stores/") ||
	path.startsWith("examples/") ||
	(path.startsWith("docs-site/") && !path.startsWith("docs-site/reference/"))

const binary = /\.(?:png|jpe?g|gif|svg|ico|webp|woff2?|ttf|pdf|wasm)$/

describe("#498: every caller moves with the namespace", () => {
	it.fails("#498: no shipped source, template or guide page serves through Http or Ai", () => {
		// The check, on planted lines and on controls it must leave alone.
		for (const planted of [
			"HttpRouter.serve(Http.layer(api))",
			"const ran = Ai.confirm(api, id)",
			'import { Api, Http } from "@causalog/api"',
			"the proposal flow (`Ai`) appends",
		])
			expect(namesHttpOrAi(planted), planted).toBe(true)
		for (const control of [
			'import { confirm } from "./Ai.js"',
			"the tests in `packages/api/src/test/Ai.test.ts` and `Http.ts`",
			"HttpRouter.serve(app)",
			"Api.layerHttp(api)",
			'import { McpServer } from "effect/ai"',
			"HttpApiBuilder.layer(api)",
		])
			expect(namesHttpOrAi(control), control).toBe(false)

		const tracked = execFileSync("git", ["ls-files", "-z", "--", "packages", "examples", "docs-site"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\0")
			.filter((path) => path !== "" && shipped(path) && !binary.test(path))
		expect(tracked.length).toBeGreaterThan(100)
		const flagged = tracked.flatMap((path) =>
			readFileSync(join(root, path), "utf8")
				.split("\n")
				.flatMap((line, index) =>
					namesHttpOrAi(line) || oldTypeName.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : []
				)
		)
		expect(flagged).toEqual([])
	})
})

describe("#498: the Api's types by their names", () => {
	it.fails("#498: the Api's types are named Services, ConfirmFailure and Client", () => {
		const dir = join(import.meta.dirname, "..")
		const sources = readdirSync(dir)
			.filter((file) => file.endsWith(".ts"))
			.map((file) => readFileSync(join(dir, file), "utf8"))
		const declarations = (pattern: RegExp) => sources.flatMap((source) => source.match(pattern) ?? [])

		const services = declarations(/export type Services\b[^=]*/g)
		expect(services).toHaveLength(1)
		expect(services[0]).toMatch(/export type Services<\s*\w+ extends (Api\.)?Any\s*>/)
		expect(declarations(/export type ConfirmFailure\b/g)).toHaveLength(1)
		const client = declarations(/export type Client\b[^=]*/g)
		expect(client).toHaveLength(1)
		expect(client[0]).toMatch(/export type Client<\s*\w+ extends (Api\.)?Any\b/)
		expect(declarations(/export type Requirements\b/g)).toEqual([])
		expect(declarations(/export type ConfirmError\b/g)).toEqual([])
	})
})
