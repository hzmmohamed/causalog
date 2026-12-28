// L13: `serve` puts the generated surfaces of an `Api` on one Worker `fetch`. The generated HTTP client
// (`Api.clientHttp`, over the RPC group) and an MCP client (`McpClient`) reach the same `fetch` and run the same
// command and query; the HTTP endpoints and their OpenAPI document answer beside them. The store is provided to
// `fetch` per request, as a Worker provides `CausalogCloudflare.postgres`'s Layer; the `Api`'s request context reads
// the Worker request; a command's response carries its commit token in a header. The Worker itself, under
// `alchemy dev`, is `examples/company`'s test.
import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Queue, Schema as S, Stream } from "effect"
import { McpClient, McpProtocol, McpSchema } from "effect/ai"
import { FetchHttpClient, HttpServerRequest } from "effect/http"
import * as HttpEffect from "effect/http/HttpEffect"
import { Actor, Model, Registry, StorageBusy, StorageRejected, StorageUnreachable } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

import { commitTokenHeader, serve } from "../Cloudflare.js"
import type { ServeOptions } from "../Cloudflare.js"

const registry = Registry.define({
	Test: {
		PackageRegistered: { payload: { ref: S.String, by: S.String }, oneFactPer: ["ref"] },
	},
})

class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}

const { Command, Query, Filter } = Model.kit(registry)

const RegisterPackage = Command.make("RegisterPackage", {
	description: "Registers a package.",
	offline: true,
	input: { ref: S.String },
	emits: ["PackageRegistered"],
	handle: (input, chain) =>
		Effect.map(Effect.service(Courier), (courier) =>
			chain.add("pkg", {
				tag: "PackageRegistered",
				payload: { ref: input.ref, by: courier.kind === "PERSON" ? courier.app.name : courier.kind },
				backlinks: {},
			})
		),
})

const Packages = Query.make("Packages", {
	description: "The Packages query.",
	params: {},
	sources: () => Filter.tag("PackageRegistered"),
	fold: (f) => f.list((event) => `${event.payload.ref} by ${event.payload.by}`),
})

const company = Model.make("Company", {
	events: registry,
	commands: [RegisterPackage],
	queries: [Packages],
})
const CompanyApi = Api.make(company, { expose: { commands: [RegisterPackage], queries: [Packages] } })

/** The request context: the courier from a header, and the host the Worker request reached. */
const courierFromRequest: Api.RequestContext<Actor.Actor, HttpServerRequest.HttpServerRequest> = ({ headers }) =>
	Effect.map(Effect.service(HttpServerRequest.HttpServerRequest), (request) =>
		Context.make(Courier, Actor.test({ app: { name: `${headers["x-courier"] ?? "nobody"}@${new URL(request.originalUrl).host}` } }))
	)

/** `CompanyApi` with its request context: what these tests serve. */
const CourierApi = Api.withRequestContext(CompanyApi, courierFromRequest)

/** A fresh in-memory store's services, built once: what a request's `fetch` is given. */
const memoryStore = Effect.map(Layer.build(Memory.layer(registry)), (services) => Layer.succeedContext(services))

/**
 * `serve`'s `fetch` as a web `fetch`. Each request is given the store `storeFor()` answers then, as a Worker
 * provides its store's Layer to each request.
 */
const workerFetch = (storeFor: () => Layer.Layer<any>, options: ServeOptions = {}) =>
	Effect.map(serve(CourierApi, options), (served) => {
		const handler = (request: Request) =>
			HttpEffect.toWebHandler(served.fetch.pipe(Effect.provide(storeFor())) as never)(request)
		return ((input: RequestInfo | URL, init?: RequestInit) =>
			handler(new Request(input, init))) as typeof globalThis.fetch
	})

const jsonOf = (result: McpSchema.CallToolResult): unknown => {
	const [first] = result.content
	return first?.type === "text" ? JSON.parse(first.text) : undefined
}

const mcpClient = (
	fetch: typeof globalThis.fetch,
	protocol: typeof McpProtocol.v2025_11_25 | typeof McpProtocol.v2026_07_28,
	courier: string
) =>
	Effect.gen(function* () {
		const transport = yield* McpClient.http({
			url: "http://company.test/mcp",
			protocol,
			headers: { "x-courier": courier },
		})
		const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
			Effect.provideService(McpClient.Transport, transport)
		)
		const tools = yield* client.listTools()
		const call = (name: string, args: Record<string, unknown>) =>
			client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args })
		return { client, tools, call }
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))

describe("serve: one fetch for HTTP, RPC and MCP", () => {
	it.effect("the generated HTTP client and an MCP client run the same command and query on one fetch", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store)

			const http = yield* Api.clientHttp(CompanyApi, {
				baseUrl: "http://company.test",
				headers: { "x-courier": "Ada" },
				fetch,
			})
			const viaHttp = yield* http.RegisterPackage({ ref: "PKG-1" })
			expect(Object.keys(viaHttp.ids)).toEqual(["pkg"])

			for (const [protocol, courier, ref] of [
				[McpProtocol.v2025_11_25, "Grace", "PKG-2"],
				[McpProtocol.v2026_07_28, "Linus", "PKG-3"],
			] as const) {
				const mcp = yield* mcpClient(fetch, protocol, courier)
				expect(mcp.client.serverInfo?.name).toBe("Company")
				expect(mcp.tools.map((tool) => tool.name)).toEqual(["RegisterPackage", "Packages"])
				const registered = yield* mcp.call("RegisterPackage", { ref })
				expect(registered.isError).not.toBe(true)
				expect(Object.keys((registered.structuredContent as { ids: object }).ids)).toEqual(["pkg"])
			}

			const expected = ["PKG-1 by Ada@company.test", "PKG-2 by Grace@company.test", "PKG-3 by Linus@company.test"]
			expect((yield* http.Packages({})).value).toEqual(expected)
			const mcp = yield* mcpClient(fetch, McpProtocol.v2026_07_28, "Linus")
			expect((jsonOf(yield* mcp.call("Packages", {})) as { value: unknown }).value).toEqual(expected)
		}).pipe(Effect.scoped)
	)

	it.effect("the HTTP endpoints and their OpenAPI document answer beside them; a command's response carries its commit token", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store)
			const post = (path: string, body: unknown) =>
				Effect.promise(() =>
					fetch(`http://company.test${path}`, {
						method: "POST",
						headers: { "content-type": "application/json", "x-courier": "Ada" },
						body: JSON.stringify(body),
					})
				)

			const command = yield* post("/commands/RegisterPackage", { ref: "PKG-1" })
			expect(command.status).toBe(200)
			const { position } = (yield* Effect.promise(() => command.json())) as { position: string }
			expect(command.headers.get(commitTokenHeader)).toBe(position)

			const query = yield* post("/queries/Packages", {})
			expect(query.status).toBe(200)
			expect(query.headers.get(commitTokenHeader)).toBeNull()
			expect(((yield* Effect.promise(() => query.json())) as { value: unknown }).value).toEqual([
				"PKG-1 by Ada@company.test",
			])

			const refused = yield* post("/commands/RegisterPackage", { ref: 42 })
			expect(refused.status).toBe(400)
			expect(refused.headers.get(commitTokenHeader)).toBeNull()

			const document = yield* Effect.promise(() => fetch("http://company.test/openapi.json"))
			expect(Object.keys(((yield* Effect.promise(() => document.json())) as { paths: object }).paths)).toEqual([
				"/commands/RegisterPackage",
				"/queries/Packages",
				"/queries/Packages/watch",
			])

			// Over RPC too: the header names the command's position.
			const rpc = yield* Effect.promise(() =>
				fetch("http://company.test/rpc", {
					method: "POST",
					// The RPC group speaks NDJSON (framed, so a query's watch can stream): one message per line.
					headers: { "content-type": "application/ndjson", "x-courier": "Ada" },
					body: `${JSON.stringify({ _tag: "Request", id: "1", tag: "RegisterPackage", payload: { ref: "PKG-2" }, headers: [] })}\n`,
				})
			)
			const lines = (yield* Effect.promise(() => rpc.text())).split("\n").filter((line) => line !== "")
			const [exit] = lines.map((line) => JSON.parse(line)) as Array<{ exit: { value: { position: string } } }>
			expect(rpc.headers.get(commitTokenHeader)).toBe(exit!.exit.value.position)
		}).pipe(Effect.scoped)
	)

	it.effect("the store is each request's: nothing of the first request is kept in the router", () =>
		Effect.gen(function* () {
			const first = yield* memoryStore
			const second = yield* memoryStore
			let current = first
			const fetch = yield* workerFetch(() => current)
			const http = yield* Api.clientHttp(CompanyApi, { baseUrl: "http://company.test", fetch })

			yield* http.RegisterPackage({ ref: "PKG-1" })
			current = second
			expect((yield* http.Packages({})).value).toEqual([])
			yield* http.RegisterPackage({ ref: "PKG-2" })
			current = first
			expect((yield* http.Packages({})).value).toEqual(["PKG-1 by nobody@company.test"])
		}).pipe(Effect.scoped)
	)

	it.effect("a surface turned off is not served", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store, { http: false, mcp: false })
			const status = (path: string, init?: RequestInit) =>
				Effect.promise(() => fetch(`http://company.test${path}`, init).then((response) => response.status))
			expect(yield* status("/openapi.json")).toBe(404)
			expect(yield* status("/mcp", { method: "POST", body: "{}" })).toBe(404)
			const http = yield* Api.clientHttp(CompanyApi, { baseUrl: "http://company.test", fetch })
			expect((yield* http.Packages({})).value).toEqual([])
		}).pipe(Effect.scoped)
	)
})

describe("serve: the store's Layer", () => {
	it.effect("is built per request; one that fails to build answers 503", () =>
		Effect.gen(function* () {
			let builds = 0
			const counted = Layer.unwrap(Effect.sync(() => (builds++, Memory.layer(registry))))
			const served = yield* serve(CourierApi, { store: counted })
			const fetch = (request: Request) => HttpEffect.toWebHandler(served.fetch)(request)
			const titles = () =>
				fetch(new Request("http://company.test/queries/Packages", { method: "POST", body: "{}" }))
			expect((yield* Effect.promise(titles)).status).toBe(200)
			expect((yield* Effect.promise(titles)).status).toBe(200)
			expect(builds).toBe(2)

			/** A request to a host whose store fails to build with `failure`: the response. */
			const answerWhenBroken = (failure: unknown) =>
				Effect.flatMap(
					serve(CompanyApi, {
						store: Layer.effectDiscard(Effect.fail(failure)) as unknown as typeof counted,
					}),
					(broken) =>
						Effect.promise(() =>
							HttpEffect.toWebHandler(broken.fetch as never)(
								new Request("http://company.test/queries/Packages", { method: "POST", body: "{}" })
							)
						)
				)
			const unreachable = yield* answerWhenBroken(
				new StorageUnreachable({ message: "connect ECONNREFUSED 10.0.0.5:5432" })
			)
			expect(unreachable.status).toBe(503)
			expect(yield* Effect.promise(() => unreachable.json())).toEqual({
				_tag: "StorageUnreachable",
				message: "The store is unreachable.",
			})
			const busy = yield* answerWhenBroken(new StorageBusy({ message: "deadlock detected" }))
			expect(busy.status).toBe(503)
			expect(yield* Effect.promise(() => busy.json())).toEqual({ _tag: "StorageBusy", message: "The store is busy." })
			const rejected = yield* answerWhenBroken(new StorageRejected({ message: 'relation "events" does not exist' }))
			expect(rejected.status).toBe(500)
			expect(yield* Effect.promise(() => rejected.text())).not.toContain("relation")
		})
	)
})

describe("#364: the commit token's header", () => {
	it.effect("#364: a command's response carries its commit token in causalog-commit-token", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store)
			const command = (ref: string) =>
				Effect.gen(function* () {
					const response = yield* Effect.promise(() =>
						fetch("http://company.test/commands/RegisterPackage", {
							method: "POST",
							headers: { "content-type": "application/json", "x-courier": "Ada" },
							body: JSON.stringify({ ref }),
						})
					)
					expect(response.status).toBe(200)
					const { position } = (yield* Effect.promise(() => response.json())) as { position: string }
					return { response, position }
				})

			const first = yield* command("PKG-1")
			const second = yield* command("PKG-2")
			expect(first.response.headers.get("causalog-commit-token")).toBe(first.position)
			expect(second.response.headers.get("causalog-commit-token")).toBe(second.position)
			expect(first.response.headers.get("causalog-commit-token")).not.toBe(
				second.response.headers.get("causalog-commit-token")
			)
			expect(first.response.headers.get("graph-commit-token")).toBeNull()
			expect(second.response.headers.get("graph-commit-token")).toBeNull()
		})
	)
})

/** A `fetch` of what `serve` gave, as `workerFetch` builds it: each request runs `served.fetch`. */
const fetchOf = (served: { readonly fetch: Effect.Effect<any, any, any> }, provide?: Layer.Layer<any>) => {
	const handler = (request: Request) => HttpEffect.toWebHandler((provide === undefined ? served.fetch : served.fetch.pipe(Effect.provide(provide))) as never)(request)
	return ((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof globalThis.fetch
}

/** The lines of `text` that give `serve` a request context of its own: its option, or the type it took. */
const servesOwnContext = (text: string): ReadonlyArray<string> =>
	text.split("\n").filter((line) => /WorkerRequestContext|\bserve\(.*\bcontext:|readonly context\?:/.test(line))

describe("#506: serve and the Api's request context", () => {
	it.effect("#506: a query's watch streams over serve's RPC", () =>
		Effect.gen(function* () {
			// The courier runs as Ada, from the store's Layer: CompanyApi carries no request context here.
			const ada = Actor.layer(Actor.test({ app: { name: "Ada@company.test" } }))
			for (const options of [{}, { http: false, mcp: false }] as const) {
				const store = Layer.merge(yield* memoryStore, ada)
				const fetch = fetchOf(yield* serve(CompanyApi, { store, ...options }))
				const http = yield* Api.clientHttp(CompanyApi, { baseUrl: "http://company.test", fetch })
				const answers = yield* Stream.toQueue(http["Packages.watch"]({ params: {} }), { capacity: "unbounded" })
				const first = yield* Queue.take(answers)
				expect(first.value).toEqual([])
				yield* http.RegisterPackage({ ref: "PKG-1" })
				let next = yield* Queue.take(answers)
				while (next.value.length === 0) next = yield* Queue.take(answers)
				expect(next.value).toEqual(["PKG-1 by Ada@company.test"])
			}
		}).pipe(Effect.scoped, Effect.timeout("5 seconds"))
	)

	it("#506: serve takes no request context of its own", () => {
		// The check, on planted lines and on its controls.
		expect(servesOwnContext("const fromHeader: WorkerRequestContext<Actor.Actor> = ")).toHaveLength(1)
		expect(servesOwnContext("const api = yield* serve(CompanyApi, { store, context: fromHeader })")).toHaveLength(1)
		expect(servesOwnContext("\treadonly context?: Context")).toHaveLength(1)
		expect(servesOwnContext("const api = Api.withRequestContext(CompanyApi, f)")).toEqual([])
		expect(servesOwnContext("const served = yield* serve(api, { store })")).toEqual([])
		expect(servesOwnContext("with the store built per request and a request context from a header")).toEqual([])

		// The package, its README, the examples that serve an Api on a Worker, and the guide.
		const root = new URL("../../../../", import.meta.url)
		const ts = (dir: string, recursive = false) =>
			(readdirSync(new URL(dir, root), { recursive }) as Array<string>)
				.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
				.map((file) => `${dir}${file}`)
		const md = (dir: string) =>
			readdirSync(new URL(dir, root))
				.filter((file) => file.endsWith(".md"))
				.map((file) => `${dir}${file}`)
		const files = [
			...ts("packages/alchemy/src/"),
			"packages/alchemy/README.md",
			...ts("examples/company/src/"),
			...ts("examples/qa-archive/src/", true),
			...md("docs-site/guide/"),
		]
		expect(files).toContain("packages/alchemy/src/Cloudflare.ts")
		expect(files).toContain("examples/qa-archive/src/worker/Worker.ts")
		const flagged = files.filter((file) => servesOwnContext(readFileSync(new URL(file, root), "utf8")).length > 0)
		expect(flagged).toEqual([])
	})

	it.effect("#506: serve runs the Api's own request context on HTTP, RPC and MCP", () =>
		Effect.gen(function* () {
			// The courier from the x-courier header and the host the Worker request reached.
			const courier: Api.RequestContext<Actor.Actor, HttpServerRequest.HttpServerRequest> = ({ headers }) =>
				Effect.map(Effect.service(HttpServerRequest.HttpServerRequest), (request) =>
					Context.make(
						Courier,
						Actor.test({ app: { name: `${headers["x-courier"] ?? "nobody"}@${new URL(request.originalUrl).host}` } })
					)
				)
			const store = yield* memoryStore
			const fetch = fetchOf(yield* serve(Api.withRequestContext(CompanyApi, courier), {}), store)
			const post = (path: string, body: unknown) =>
				Effect.promise(() =>
					fetch(`http://company.test${path}`, {
						method: "POST",
						headers: { "content-type": "application/json", "x-courier": "Ada" },
						body: JSON.stringify(body),
					})
				)

			const command = yield* post("/commands/RegisterPackage", { ref: "PKG-1" })
			expect(command.status).toBe(200)
			const { position } = (yield* Effect.promise(() => command.json())) as { position: string }
			expect(command.headers.get(commitTokenHeader)).toBe(position)

			const http = yield* Api.clientHttp(CompanyApi, {
				baseUrl: "http://company.test",
				headers: { "x-courier": "Grace" },
				fetch,
			})
			yield* http.RegisterPackage({ ref: "PKG-2" })
			const mcp = yield* mcpClient(fetch, McpProtocol.v2025_11_25, "Linus")
			const registered = yield* mcp.call("RegisterPackage", { ref: "PKG-3" })
			expect(registered.isError).not.toBe(true)

			expect((yield* http.Packages({})).value).toEqual([
				"PKG-1 by Ada@company.test",
				"PKG-2 by Grace@company.test",
				"PKG-3 by Linus@company.test",
			])
			const query = yield* post("/queries/Packages", {})
			expect(query.status).toBe(200)
			expect(query.headers.get(commitTokenHeader)).toBeNull()
		}).pipe(Effect.scoped)
	)
})
