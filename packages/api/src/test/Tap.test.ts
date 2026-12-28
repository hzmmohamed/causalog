// `Api.tap`: a host's hook on each command's success, on every surface the `Api` is served on (RPC, HTTP and
// MCP), and never on a query's answer or a refusal.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { McpClient, McpProtocol, McpTest } from "effect/ai"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { Actor, EventStore, Model } from "causalog"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { defaultMcpProtocols, mcpTools } from "../Ai.js"
import { AddBook, JoinLibrary, library, LibraryActor, libraryRegistry, LoanBook, Titles } from "./fixture.js"

/** The member running a command: by the `x-member` header, as `Ai.test.ts` builds it. */
const memberFromHeader: Api.RequestContext<Actor.Actor> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, Actor.test({ app: { name: headers["x-member"] ?? "nobody" } })))

/** One memory store, built once: the services every request of a router is given, and the tests read. */
const memoryStore = Layer.build(Memory.layer(libraryRegistry))

/** A web `fetch` of a router holding `app` (an `Api.layer` with its store provided). */
const routerFetch = (app: Layer.Layer<never, unknown, HttpRouter.HttpRouter>) =>
	Effect.gen(function* () {
		const web = HttpRouter.toWebHandler(app as Layer.Layer<never, never, HttpRouter.HttpRouter>, {
			disableLogger: true,
		})
		yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
		return ((input: RequestInfo | URL, init?: RequestInit) =>
			web.handler(new Request(input, init))) as typeof globalThis.fetch
	})

/** An MCP client of the router's `/mcp`: calls a tool by name. */
const mcpClient = (fetch: typeof globalThis.fetch, headers: Record<string, string> = {}) =>
	Effect.gen(function* () {
		const transport = yield* McpClient.http({
			url: "http://library.test/mcp",
			protocol: McpProtocol.v2025_11_25,
			headers,
		})
		const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
			Effect.provideService(McpClient.Transport, transport)
		)
		const tools = yield* client.listTools()
		return (name: string, args: Record<string, unknown>) =>
			client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args })
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))

/** POST `body` to `path` of the router, as JSON: the status and the parsed answer. */
const post = (fetch: typeof globalThis.fetch, path: string, body: unknown) =>
	Effect.promise(async () => {
		const response = await fetch(`http://library.test${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		})
		return { status: response.status, json: (await response.json()) as Record<string, unknown> }
	})

describe("#506: Api.tap", () => {
	it.effect("#506: Api.tap sees each command's success on RPC, HTTP and MCP, and never a query's", () =>
		Effect.gen(function* () {
			const services = yield* memoryStore
			const store = Layer.succeedContext(services)

			const api = Api.make(library, { expose: { commands: [AddBook, LoanBook], queries: [Titles] } })
			const record: Array<readonly [string, unknown]> = []
			const tapped: typeof api = Api.tap(api, {
				command: (name: string, success: { readonly position: string }) =>
					Effect.sync(() => record.push([name, success.position])),
			})
			const fetch = yield* routerFetch(Api.layer(tapped).pipe(Layer.provide(store)))

			// A command on each surface: AddBook over RPC, LoanBook over HTTP, AddBook as an MCP tool.
			const rpc = yield* Api.clientHttp(tapped, { baseUrl: "http://library.test", fetch })
			const added = yield* rpc.AddBook({ title: "Seeing Like a State", member: "Mary" })
			const { book, member } = added.ids
			const loaned = yield* post(fetch, "/commands/LoanBook", { book, member })
			expect(loaned.status).toBe(200)
			const tool = yield* mcpClient(fetch)
			const viaTool = yield* tool("AddBook", { title: "Metis", member: "Tom" })
			expect(viaTool.isError).not.toBe(true)
			const toolPosition = (viaTool.structuredContent as { readonly position: string }).position
			expect(record).toEqual([
				["AddBook", added.position],
				["LoanBook", loaned.json["position"]],
				["AddBook", toolPosition],
			])

			// A query on each surface, and a refusal, add nothing.
			expect((yield* rpc.Titles({})).value).toEqual(["Seeing Like a State", "Metis"])
			expect((yield* post(fetch, "/queries/Titles", {})).status).toBe(200)
			expect((yield* tool("Titles", {})).isError).not.toBe(true)
			const refused = yield* Effect.flip(rpc.LoanBook({ book, member }))
			expect(refused).toMatchObject({ _tag: "BookAlreadyLoaned" })
			expect(record).toHaveLength(3)

			// Second set: a tap of an Api with a request context, which the command still runs under.
			const second = yield* memoryStore
			const joined: Array<readonly [string, unknown]> = []
			const withMember = Api.withRequestContext(
				Api.make(library, { expose: { commands: [AddBook, LoanBook, JoinLibrary], queries: [Titles] } }),
				memberFromHeader
			)
			const tappedMember: typeof withMember = Api.tap(withMember, {
				command: (name: string, success: { readonly position: string }) =>
					Effect.sync(() => joined.push([name, success.position])),
			})
			const memberFetch = yield* routerFetch(
				Api.layer(tappedMember).pipe(Layer.provide(Layer.succeedContext(second)))
			)
			const asAda = yield* Api.clientHttp(tappedMember, {
				baseUrl: "http://library.test",
				headers: { "x-member": "Ada" },
				fetch: memberFetch,
			})
			const join = yield* asAda.JoinLibrary({})
			expect(joined).toEqual([["JoinLibrary", join.position]])
			const stored = yield* Effect.gen(function* () {
				const events = yield* EventStore
				const { Filter } = Model.kit(libraryRegistry)
				const members = yield* events.count(Filter.tag("MemberRegistered"))
				const event = yield* events.getById(join.ids.member as never)
				return { members, tag: event.tag, payload: event.payload }
			}).pipe(Effect.provideContext(second))
			expect(stored).toEqual({ members: 1, tag: "MemberRegistered", payload: { name: "Ada" } })
		}).pipe(Effect.scoped)
	)
})

describe("Api.tap's hooks", () => {
	/** How many events of `tag` the store holds. */
	const count = (tag: "BookAdded" | "BookLoaned") =>
		Effect.flatMap(EventStore, (events) => events.count(Model.kit(libraryRegistry).Filter.tag(tag)))

	it.effect("a hook that fails or dies is logged; the command still answers its success, appended once", () =>
		Effect.gen(function* () {
			const api = Api.make(library, { expose: { commands: [AddBook] } })
			for (const hook of [() => Effect.die("the hook died"), () => Effect.fail("the hook failed"), () => {
				throw new Error("the hook threw")
			}]) {
				const services = yield* memoryStore
				const tapped = Api.tap(api, { command: hook as never })
				// In process.
				const added = yield* Api.clientInProcess(tapped).AddBook({ title: "Metis", member: "Mary" }).pipe(
					Effect.provideContext(services)
				)
				expect(typeof added.position).toBe("string")
				// Over HTTP: the answer is the success.
				const fetch = yield* routerFetch(Api.layer(tapped).pipe(Layer.provide(Layer.succeedContext(services))))
				const viaHttp = yield* post(fetch, "/commands/AddBook", { title: "Seeing Like a State", member: "Tom" })
				expect(viaHttp.status).toBe(200)
				expect(typeof viaHttp.json["position"]).toBe("string")
				expect(yield* count("BookAdded").pipe(Effect.provideContext(services))).toBe(2)
			}
		}).pipe(Effect.scoped)
	)

	it.effect("a proposal runs nothing; the hook runs once, when Api.confirm appends it", () =>
		Effect.gen(function* () {
			const record: Array<readonly [string, string]> = []
			const tapped = Api.tap(Api.make(library, { expose: { commands: [AddBook, LoanBook] } }), {
				command: (name, success) => Effect.sync(() => record.push([name, success.position])),
			})
			const client = yield* McpTest.makeClient(mcpTools(tapped, { confirm: ["LoanBook"] } as never), {
				protocols: defaultMcpProtocols,
			})
			const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			expect(record.map(([name]) => name)).toEqual(["AddBook"])
			const proposed = yield* client.callTool({ name: "LoanBook", arguments: ids })
			const { proposal } = proposed.structuredContent as { proposal: { id: string } }
			expect(record.map(([name]) => name)).toEqual(["AddBook"])
			expect(yield* count("BookLoaned")).toBe(0)

			const ran = (yield* Api.confirm(tapped, proposal.id)) as { position: string }
			expect(record).toEqual([record[0], ["LoanBook", ran.position]])
			expect(yield* count("BookLoaned")).toBe(1)
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Api.Proposals.layerMemory]))
	)

	it.effect("a tap of a tap runs both hooks, the earlier first", () =>
		Effect.gen(function* () {
			const services = yield* memoryStore
			const order: Array<string> = []
			const first = Api.tap(Api.make(library, { expose: { commands: [AddBook] } }), {
				command: (name) => Effect.sync(() => order.push(`first ${name}`)),
			})
			const both = Api.tap(first, { command: (name) => Effect.sync(() => order.push(`second ${name}`)) })
			yield* Api.clientInProcess(both)
				.AddBook({ title: "Metis", member: "Mary" })
				.pipe(Effect.provideContext(services))
			expect(order).toEqual(["first AddBook", "second AddBook"])
			// The Api it wraps keeps only its own hook.
			yield* Api.clientInProcess(first)
				.AddBook({ title: "Metis", member: "Tom" })
				.pipe(Effect.provideContext(services))
			expect(order).toEqual(["first AddBook", "second AddBook", "first AddBook"])
		}).pipe(Effect.scoped)
	)
})
