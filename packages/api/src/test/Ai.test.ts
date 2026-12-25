// U02 (second half): the `Api` as MCP tools. An MCP client lists the exposed
// commands and queries, with their descriptions, and calls a command and a
// query; a refusal arrives as a tagged JSON result. Once in memory
// (`McpTest`), once over HTTP (`McpClient`) against the endpoint `toMcp`
// mounts beside the RPC group on the same app.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Option, Schema as S } from "effect"
import { TestClock } from "effect/testing"
import { McpClient, McpProtocol, McpSchema, McpTest } from "effect/ai"
import { FetchHttpClient, Headers, HttpRouter } from "effect/http"
import { Memory } from "causalog/memory"

import { Ai, Api } from "../index.js"
import { AddBook, JoinLibrary, library, LibraryActor, libraryRegistry, LoanBook, LoansOf, Titles } from "./fixture.js"

import { Actor, EventStore, Model, Registry, StorageUnreachable } from "causalog"

const memberFromHeader: Api.RequestContext<Actor.Identifier> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, Actor.test({ name: headers["x-member"] ?? "nobody" })))

const LibraryApi = Api.withRequestContext(
	Api.make(library, {
		expose: { commands: [AddBook, LoanBook, JoinLibrary], queries: [LoansOf, Titles] },
	}),
	memberFromHeader
)

/** A tool result's error classification (`_meta`), if it is an error. */
const errorInfo = (result: McpSchema.CallToolResult) =>
	result.isError === true ? result._meta?.[McpSchema.TOOL_ERROR_META_KEY] : undefined

/** A tool result's first text block, parsed as JSON. */
const jsonOf = (result: McpSchema.CallToolResult): unknown => {
	const [first] = result.content
	return first?.type === "text" ? JSON.parse(first.text) : undefined
}

/** One scenario, through any way of listing and calling tools. */
const scenario = (client: {
	readonly list: Effect.Effect<ReadonlyArray<McpSchema.Tool>, unknown>
	readonly call: (name: string, args: Record<string, unknown>) => Effect.Effect<McpSchema.CallToolResult, unknown>
}) =>
	Effect.gen(function* () {
		const tools = yield* client.list
		const added = yield* client.call("AddBook", { title: "Seeing Like a State", member: "Mary" })
		const answer = added.structuredContent as {
			ids: { book: string; member: string }
			all: Array<string>
			appended: Array<string>
		}
		const { ids } = answer
		const loaned = yield* client.call("LoanBook", ids)
		const refused = yield* client.call("LoanBook", ids)
		const malformed = yield* client.call("LoanBook", { book: 42, member: ids.member })
		const joined = yield* client.call("JoinLibrary", {})
		const loans = yield* client.call("LoansOf", { book: ids.book })
		const titles = yield* client.call("Titles", {})
		return {
			tools: tools.map((tool) => ({
				name: tool.name,
				description: tool.description,
				readOnly: tool.annotations?.readOnlyHint,
				destructive: tool.annotations?.destructiveHint,
			})),
			// `ids` by name, `all` in chain order, `appended` what this call stored.
			added: { all: answer.all.join() === [ids.book, ids.member].join(), appended: answer.appended.length },
			loanBookInput: tools.find((tool) => tool.name === "LoanBook")?.inputSchema,
			loaned: {
				isError: loaned.isError,
				all: (loaned.structuredContent as { all: Array<string> }).all.length,
				ids: Object.keys((loaned.structuredContent as { ids: object }).ids),
			},
			refused: { isError: refused.isError, info: errorInfo(refused), json: jsonOf(refused) },
			malformed: { isError: malformed.isError, info: errorInfo(malformed) },
			joined: (joined.structuredContent as { reply: unknown }).reply,
			loans: (loans.structuredContent as { value: unknown }).value,
			titles: (titles.structuredContent as { value: unknown }).value,
		}
	})

const expected = (joinedAs: string) => ({
	tools: [
		{ name: "AddBook", description: "Add a book, with the member who brought it.", readOnly: false, destructive: false },
		{ name: "LoanBook", description: "Loan a book to a member.", readOnly: false, destructive: false },
		{ name: "JoinLibrary", description: "Register the member running it.", readOnly: false, destructive: false },
		// A query's description ends with its sources and fold as Cypher/GQL (QL07).
		{
			name: "LoansOf",
			description:
				"How many times a book was loaned.\n\n```cypher\nMATCH (e:BookLoaned)-[:book]->(:BookAdded {id: $book})\nRETURN count(e)\n```",
			readOnly: true,
			destructive: false,
		},
		{
			name: "Titles",
			description:
				"Every book's title, in the order they were added.\n\n```cypher\nMATCH (e:BookAdded)\n" +
				"RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript\n```",
			readOnly: true,
			destructive: false,
		},
	],
	loanBookInput: expect.objectContaining({
		type: "object",
		properties: { book: { type: "string" }, member: { type: "string" } },
		required: ["book", "member"],
	}),
	added: { all: true, appended: 2 },
	loaned: { isError: false, all: 1, ids: ["loan"] },
	refused: {
		isError: true,
		info: { kind: "failure", tag: "RequirementFailed" },
		json: expect.objectContaining({
			_tag: "RequirementFailed",
			errorTypeName: "BookAlreadyLoaned",
			violations: [expect.objectContaining({ requirementName: "Book on the shelf", errorTypeName: "BookAlreadyLoaned" })],
		}),
	},
	malformed: { isError: true, info: { kind: "invalidInput" } },
	joined: { name: joinedAs },
	loans: 1,
	titles: ["Seeing Like a State"],
})

describe("Api as MCP tools (U02)", () => {
	it("toToolkit has one tool per exposed command and query, and nothing else", () => {
		const toolkit = Ai.toToolkit(LibraryApi)
		expect(Object.keys(toolkit.tools)).toEqual(["AddBook", "LoanBook", "JoinLibrary", "LoansOf", "Titles"])
		expect(toolkit.tools.LoanBook.description).toBe("Loan a book to a member.")
		expect(toolkit.tools.LoanBook.failureMode).toBe("return")
	})

	it.effect("in memory (McpTest): lists, calls a command and a query; a refusal is a tagged result", () =>
		Effect.gen(function* () {
			const client = yield* McpTest.makeClient(Ai.mcpTools(LibraryApi), {
				protocols: Ai.defaultMcpProtocols,
			})
			const result = yield* scenario({
				list: Effect.map(client.listTools(), (listed) => listed.tools),
				call: (name, args) => client.callTool({ name, arguments: args }),
			})
			// No HTTP request, so no headers: the middleware names nobody.
			expect(result).toEqual(expected("nobody"))
		}).pipe(Effect.scoped, Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("over HTTP (McpClient): the endpoint beside the RPC group answers the same, with the request's headers", () => {
		const web = HttpRouter.toWebHandler(
			Layer.mergeAll(Api.layerHttp(LibraryApi), Ai.toMcp(LibraryApi)).pipe(
				Layer.provide(Memory.layer(libraryRegistry))
			),
			{ disableLogger: true }
		)
		const fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
			web.handler(new Request(input, init))) as typeof globalThis.fetch
		return Effect.gen(function* () {
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const transport = yield* McpClient.http({
				url: "http://library.test/mcp",
				protocol: McpProtocol.v2025_11_25,
				headers: { "x-member": "Ada" },
			})
			const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
				Effect.provideService(McpClient.Transport, transport)
			)
			expect(client.serverInfo?.name).toBe("Library")
			const tools = yield* client.listTools()
			const result = yield* scenario({
				list: Effect.succeed(tools),
				call: (name, args) => client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args }),
			})
			expect(result).toEqual(expected("Ada"))

			// The RPC group is still served on the same app.
			const rpc = yield* Api.clientHttp(LibraryApi, { baseUrl: "http://library.test", fetch })
			expect((yield* rpc.Titles({})).value).toEqual(["Seeing Like a State"])
		}).pipe(
			Effect.scoped,
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, fetch)
		)
	})
})

const { Command, Filter } = Model.kit(libraryRegistry)

/** A proposal as a tool answers it. */
interface Proposed {
	readonly proposal: {
		readonly id: string
		readonly command: string
		readonly expiresAt: number
		readonly plan: { readonly events: ReadonlyArray<unknown>; readonly at?: string; readonly reply?: unknown }
	}
}

/** The stored events `ids` names, as a plan describes them (a backlink as the id it names). */
const storedAsPlanned = (ids: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* Effect.forEach(Object.entries(ids), ([name, id]) =>
			Effect.map(store.getById(id as never), (event) => ({
				name,
				tag: event.tag,
				payload: event.payload,
				backlinks: event.backlinks,
			}))
		)
	})

const count = (tag: "BookLoaned" | "MemberRegistered") =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.count(Filter.tag(tag))
	})

/** A command whose reply is not JSON as it is: a bigint and a date. */
const CountBooks = Command.make("CountBooks", {
	description: "Counts the books, registering the counter.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	reply: S.Struct({ copies: S.BigIntFromString, since: S.DateFromString }),
	handle: (_input, chain) => ({
		chain: chain.add("counter", { tag: "MemberRegistered", payload: { name: "Counter" }, backlinks: {} }),
		reply: { copies: 3n, since: new Date("2026-12-17T00:00:00.000Z") },
	}),
})

const CountingApi = Api.withRequestContext(
	Api.make(Model.make("Counting", { events: libraryRegistry, commands: [CountBooks], queries: [] }), {
		expose: { commands: [CountBooks], queries: [] },
	}),
	memberFromHeader
)

describe("Ai: confirmation (a proposal, then a person's confirm)", () => {
	const confirming = { confirm: ["LoanBook", "JoinLibrary"] as const }
	const provided = <A, E, R>(self: Effect.Effect<A, E, R>) =>
		self.pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	const mcp = (api: typeof LibraryApi | typeof CountingApi = LibraryApi) =>
		McpTest.makeClient(Ai.mcpTools(api, confirming as never), { protocols: Ai.defaultMcpProtocols })

	it("marks the confirmed command's tool, and leaves the others as they are", () => {
		const toolkit = Ai.toToolkit(LibraryApi, confirming)
		expect(toolkit.tools.LoanBook.description).toMatch(/Needs a person's confirmation/)
		expect(toolkit.tools.AddBook.description).toBe("Add a book, with the member who brought it.")
	})

	it.effect("the tool proposes and appends nothing; confirm appends exactly the plan's events, once", () =>
		provided(
			Effect.gen(function* () {
				const client = yield* mcp()
				const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
				const { ids } = added.structuredContent as { ids: { book: string; member: string } }
				const proposed = yield* client.callTool({ name: "LoanBook", arguments: ids })
				const { proposal } = proposed.structuredContent as Proposed
				expect(proposal.command).toBe("LoanBook")
				expect(proposal.plan.events).toEqual([
					{ name: "loan", tag: "BookLoaned", payload: {}, backlinks: { book: ids.book, member: ids.member } },
				])
				expect(yield* count("BookLoaned")).toBe(0)

				const ran = (yield* Ai.confirm(LibraryApi, proposal.id)) as { ids: Record<string, string> }
				expect(yield* storedAsPlanned(ran.ids)).toEqual(proposal.plan.events)
				expect(yield* count("BookLoaned")).toBe(1)
				// Used up.
				const again = yield* Effect.flip(Ai.confirm(LibraryApi, proposal.id))
				expect(again).toMatchObject({ _tag: "ProposalNotFound", id: proposal.id })
			})
		)
	)

	it.effect("a plan made as nobody, confirmed as another member, is refused and appends nothing (DR-80)", () =>
		provided(
			Effect.gen(function* () {
				const client = yield* mcp()
				// Through MCP with no headers: the middleware names nobody.
				const proposed = yield* client.callTool({ name: "JoinLibrary", arguments: {} })
				const { proposal } = proposed.structuredContent as Proposed
				expect(proposal.plan.events).toEqual([
					{ name: "member", tag: "MemberRegistered", payload: { name: "nobody" }, backlinks: {} },
				])
				expect(proposal.plan.reply).toEqual({ name: "nobody" })

				const refused = yield* Effect.flip(Ai.confirm(LibraryApi, proposal.id, { headers: Headers.fromInput({ "x-member": "Ada" }) }))
				expect(refused).toMatchObject({ _tag: "PlanChanged", command: "JoinLibrary", reason: "events" })
				expect(yield* count("MemberRegistered")).toBe(0)

				// Not used up: confirmed as the member it was planned as, it appends the plan.
				const ran = (yield* Ai.confirm(LibraryApi, proposal.id)) as { ids: Record<string, string>; reply: unknown }
				expect(yield* storedAsPlanned(ran.ids)).toEqual(proposal.plan.events)
				expect(ran.reply).toEqual({ name: "nobody" })
			})
		)
	)

	it.effect("a confirm refused for good (a requirement that no longer holds) uses the proposal up", () =>
		provided(
			Effect.gen(function* () {
				const client = yield* mcp()
				const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
				const { ids } = added.structuredContent as { ids: { book: string; member: string } }
				const first = (yield* client.callTool({ name: "LoanBook", arguments: ids })).structuredContent as Proposed
				const second = (yield* client.callTool({ name: "LoanBook", arguments: ids })).structuredContent as Proposed
				yield* Ai.confirm(LibraryApi, first.proposal.id)
				const refused = yield* Effect.flip(Ai.confirm(LibraryApi, second.proposal.id))
				expect(refused).toMatchObject({ _tag: "RequirementFailed", errorTypeName: "BookAlreadyLoaned" })
				expect(yield* Effect.flip(Ai.confirm(LibraryApi, second.proposal.id))).toMatchObject({
					_tag: "ProposalNotFound",
				})
				expect(yield* count("BookLoaned")).toBe(1)
			})
		)
	)

	it.effect("a confirm whose append committed and then failed uses the proposal up: no second append", () => {
		// The reviewer's reproduction: an occurrence tag (two runs, two events) and a
		// store that commits, then reports storage out of reach once.
		const notes = Registry.define({ Notes: { NoteTaken: { payload: { text: S.String }, oneFactPer: "occurrence" } } })
		const TakeNote = Model.kit(notes).Command.make("TakeNote", {
			description: "Takes a note.",
			offline: true,
			input: { text: S.String },
			emits: ["NoteTaken"],
			handle: (input, chain) => chain.add("note", { tag: "NoteTaken", payload: { text: input.text }, backlinks: {} }),
		})
		const NotesApi = Api.make(Model.make("Notes", { events: notes, commands: [TakeNote], queries: [] }), {
			expose: { commands: [TakeNote], queries: [] },
		})
		const lostAck = Layer.effect(
			EventStore,
			Effect.gen(function* () {
				const store = yield* EventStore
				let failed = false
				return EventStore.of({
					...store,
					append: (chain, options) =>
						Effect.flatMap(store.append(chain, options), (appended) => {
							if (failed) return Effect.succeed(appended)
							failed = true
							return Effect.fail(new StorageUnreachable({ message: "the acknowledgement was lost" }))
						}),
				})
			})
		).pipe(Layer.provideMerge(Memory.layer(notes)))
		return Effect.gen(function* () {
			const store = yield* EventStore
			const stored = store.count(Model.kit(notes).Filter.tag("NoteTaken"))
			const client = yield* McpTest.makeClient(Ai.mcpTools(NotesApi, { confirm: "all" }), {
				protocols: Ai.defaultMcpProtocols,
			})
			const { proposal } = (yield* client.callTool({ name: "TakeNote", arguments: { text: "milk" } }))
				.structuredContent as Proposed
			const failed = yield* Effect.flip(Ai.confirm(NotesApi, proposal.id))
			expect(failed).toMatchObject({ _tag: "StorageUnreachable" })
			expect(yield* stored).toBe(1)
			// Used up: the append may have committed (it did), so no second confirm runs it.
			expect(yield* Effect.flip(Ai.confirm(NotesApi, proposal.id))).toMatchObject({ _tag: "ProposalNotFound" })
			expect(yield* stored).toBe(1)
		}).pipe(Effect.scoped, Effect.provide([lostAck, Ai.Proposals.layerMemory]))
	})

	it.effect("storage out of reach before the append (while the run reads) keeps the proposal", () => {
		/** The same store, its next read failing once. */
		const readFailsOnce = Layer.effect(
			EventStore,
			Effect.gen(function* () {
				const store = yield* EventStore
				let failed = false
				return EventStore.of({
					...store,
					captureContext: ((filters: Parameters<typeof store.captureContext>[0], options?: Parameters<typeof store.captureContext>[1]) => {
						if (failed) return store.captureContext(filters, options)
						failed = true
						return Effect.fail(new StorageUnreachable({ message: "the store is out of reach" }))
					}) as typeof store.captureContext,
				})
			})
		)
		return provided(
			Effect.gen(function* () {
				const client = yield* mcp()
				const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
				const { ids } = added.structuredContent as { ids: { book: string; member: string } }
				const { proposal } = (yield* client.callTool({ name: "LoanBook", arguments: ids })).structuredContent as Proposed
				const failed = yield* Effect.flip(Ai.confirm(LibraryApi, proposal.id).pipe(Effect.provide(readFailsOnce)))
				expect(failed).toMatchObject({ _tag: "StorageUnreachable" })
				expect(yield* count("BookLoaned")).toBe(0)
				// Nothing was appended, so it is kept: confirmed again, it appends.
				yield* Ai.confirm(LibraryApi, proposal.id)
				expect(yield* count("BookLoaned")).toBe(1)
			})
		)
	})

	it.effect("a proposal confirmed after it expired is not found", () =>
		provided(
			Effect.gen(function* () {
				const client = yield* mcp()
				const { proposal } = (yield* client.callTool({ name: "JoinLibrary", arguments: {} })).structuredContent as Proposed
				expect(proposal.expiresAt).toBe(Ai.PROPOSAL_TTL_MILLIS)
				yield* TestClock.adjust(Ai.PROPOSAL_TTL_MILLIS)
				expect(yield* Effect.flip(Ai.confirm(LibraryApi, proposal.id))).toMatchObject({
					_tag: "ProposalNotFound",
					id: proposal.id,
				})
				expect(yield* count("MemberRegistered")).toBe(0)
			})
		)
	)

	it.effect("the memory store drops an expired proposal, not only hides it", () =>
		Effect.gen(function* () {
			const proposals = yield* Ai.Proposals
			const plan = { events: [], requirements: [] }
			yield* proposals.put({ id: "old", command: "JoinLibrary", input: {}, plan, expiresAt: 100 })
			expect(Option.isSome(yield* proposals.get("old"))).toBe(true)
			// Past its expiry, any call drops it...
			yield* TestClock.setTime(200)
			yield* proposals.put({ id: "new", command: "JoinLibrary", input: {}, plan, expiresAt: 10_000 })
			// ...so even a clock read before its expiry no longer finds it.
			yield* TestClock.setTime(0)
			expect(Option.isNone(yield* proposals.get("old"))).toBe(true)
			expect(Option.isSome(yield* proposals.get("new"))).toBe(true)
		}).pipe(Effect.provide(Ai.Proposals.layerMemory))
	)

	it.effect("a plan's reply is encoded with the command's reply schema (a bigint, a date)", () =>
		Effect.gen(function* () {
			const client = yield* McpTest.makeClient(Ai.mcpTools(CountingApi, { confirm: "all" }), {
				protocols: Ai.defaultMcpProtocols,
			})
			const proposed = yield* client.callTool({ name: "CountBooks", arguments: {} })
			expect(proposed.isError).toBeFalsy()
			const { proposal } = proposed.structuredContent as Proposed
			expect(proposal.plan.reply).toEqual({ copies: "3", since: "2026-12-17T00:00:00.000Z" })
			const ran = (yield* Ai.confirm(CountingApi, proposal.id)) as { reply: unknown }
			expect(ran.reply).toEqual({ copies: 3n, since: new Date("2026-12-17T00:00:00.000Z") })
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	)

	it.effect("a refused plan is the tool's tagged result, and nothing is proposed", () =>
		provided(
			Effect.gen(function* () {
				const client = yield* mcp()
				const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
				const { ids } = added.structuredContent as { ids: { book: string; member: string } }
				const proposed = yield* client.callTool({ name: "LoanBook", arguments: ids })
				const { proposal } = proposed.structuredContent as Proposed
				yield* Ai.confirm(LibraryApi, proposal.id)
				const refused = yield* client.callTool({ name: "LoanBook", arguments: ids })
				expect(refused.isError).toBe(true)
				expect(errorInfo(refused)).toEqual({ kind: "failure", tag: "RequirementFailed" })
			})
		)
	)
})

describe("Ai: catalogue mode", () => {
	const catalogue = { mode: "catalogue", confirm: ["LoanBook"] } as const

	it("is two tools, whatever the Api exposes", () => {
		expect(Object.keys(Ai.toToolkit(LibraryApi, catalogue).tools)).toEqual(["find_operations", "run_operation"])
	})

	const catalogueClient = (options: Ai.ToolkitOptions) =>
		Effect.map(
			McpTest.makeClient(Ai.mcpTools(LibraryApi, options as never), { protocols: Ai.defaultMcpProtocols }),
			(client) => ({
				find: (query: string) => client.callTool({ name: "find_operations", arguments: { query } }),
				run: (name: string, input: unknown) =>
					client.callTool({
						name: "run_operation",
						arguments: { name, inputJson: typeof input === "string" ? input : JSON.stringify(input) },
					}),
			})
		)

	it.effect("finds operations with their input schema, and runs them by name (confirmation applies)", () =>
		Effect.gen(function* () {
			const { find, run } = yield* catalogueClient(catalogue)
			const found = yield* find("loan a book")
			const operations = found.structuredContent as Array<{ name: string; kind: string; input: { type: string } }>
			expect(operations[0]).toMatchObject({ name: "LoanBook", kind: "command", input: { type: "object" } })
			// An empty query lists every operation.
			const all = (yield* find("")).structuredContent as Array<{ name: string }>
			expect(all.map((operation) => operation.name).sort()).toEqual(
				["AddBook", "JoinLibrary", "LoanBook", "LoansOf", "Titles"].sort()
			)

			const added = yield* run("AddBook", { title: "Metis", member: "Mary" })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			const proposed = yield* run("LoanBook", ids)
			expect((proposed.structuredContent as Proposed).proposal.command).toBe("LoanBook")
			const loans = yield* run("LoansOf", { book: ids.book })
			expect((loans.structuredContent as { value: number }).value).toBe(0)
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	)

	it.effect("answers each failure as its tag, as the per-operation tools do", () =>
		Effect.gen(function* () {
			const { run } = yield* catalogueClient({ mode: "catalogue" })
			const added = yield* run("AddBook", { title: "Metis", member: "Mary" })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			expect((yield* run("LoanBook", ids)).isError).toBeFalsy()

			const refused = yield* run("LoanBook", ids)
			expect(refused.isError).toBe(true)
			expect(errorInfo(refused)).toEqual({ kind: "failure", tag: "RequirementFailed" })
			expect(jsonOf(refused)).toMatchObject({ _tag: "RequirementFailed", errorTypeName: "BookAlreadyLoaned" })

			// An input the command's schema refuses.
			const malformed = yield* run("LoanBook", { book: 42, member: ids.member })
			expect(errorInfo(malformed)).toEqual({ kind: "failure", tag: "InputInvalid" })
			// inputJson that is not JSON.
			const notJson = yield* run("LoanBook", "{book:")
			expect(errorInfo(notJson)).toEqual({ kind: "failure", tag: "InputInvalid" })
			expect(jsonOf(notJson)).toMatchObject({ _tag: "InputInvalid", message: "inputJson is not JSON." })
			// A query's parameters that do not decode.
			const badParams = yield* run("LoansOf", { book: 42 })
			expect(errorInfo(badParams)).toEqual({ kind: "failure", tag: "InputInvalid" })
			// A name the Api does not expose.
			const unknown = yield* run("BurnBooks", {})
			expect(errorInfo(unknown)).toEqual({ kind: "failure", tag: "UnknownOperation" })
			expect(jsonOf(unknown)).toMatchObject({ _tag: "UnknownOperation", name: "BurnBooks" })
		}).pipe(Effect.scoped, Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("a refused plan is a tagged result too", () =>
		Effect.gen(function* () {
			const { run } = yield* catalogueClient(catalogue)
			const added = yield* run("AddBook", { title: "Metis", member: "Mary" })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			const { proposal } = (yield* run("LoanBook", ids)).structuredContent as Proposed
			yield* Ai.confirm(LibraryApi, proposal.id)
			const refused = yield* run("LoanBook", ids)
			expect(errorInfo(refused)).toEqual({ kind: "failure", tag: "RequirementFailed" })
			expect(jsonOf(refused)).toMatchObject({ _tag: "RequirementFailed", errorTypeName: "BookAlreadyLoaned" })
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	)

	it.effect("toMcp takes the same options as `tools`", () => {
		const web = HttpRouter.toWebHandler(
			Ai.toMcp(LibraryApi, { tools: { mode: "catalogue" } }).pipe(Layer.provide(Memory.layer(libraryRegistry))),
			{ disableLogger: true }
		)
		const fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
			web.handler(new Request(input, init))) as typeof globalThis.fetch
		return Effect.gen(function* () {
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const transport = yield* McpClient.http({ url: "http://library.test/mcp", protocol: McpProtocol.v2025_11_25 })
			const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
				Effect.provideService(McpClient.Transport, transport)
			)
			const tools = yield* client.listTools()
			expect(tools.map((tool) => tool.name)).toEqual(["find_operations", "run_operation"])
		}).pipe(
			Effect.scoped,
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, fetch)
		)
	})
})

describe("#495: the Api's tags named by the rule", () => {
	it.effect.fails("#495: a tool call to an operation the Api does not hold is OperationUnknown", () =>
		Effect.gen(function* () {
			const client = yield* McpTest.makeClient(Ai.mcpTools(LibraryApi, { mode: "catalogue" }), {
				protocols: Ai.defaultMcpProtocols,
			})
			/** `run_operation` of `name`, as the file's catalogue client calls it. */
			const run = (name: string) =>
				client.callTool({ name: "run_operation", arguments: { name, inputJson: JSON.stringify({}) } })

			for (const name of ["BurnBooks", "ReturnBook"]) {
				const unknown = yield* run(name)
				expect(unknown.isError, name).toBe(true)
				expect(errorInfo(unknown), name).toEqual({ kind: "failure", tag: "OperationUnknown" })
				expect(jsonOf(unknown), name).toMatchObject({ _tag: "OperationUnknown", name })
			}

			// The package's exports, its namespaces' included: the new name, never the old.
			const entry: Readonly<Record<string, unknown>> = yield* Effect.promise(() => import("../index.js"))
			const keys = Object.entries(entry).flatMap(([key, value]) =>
				typeof value === "object" && value !== null ? [key, ...Object.keys(value)] : [key]
			)
			expect(keys).toContain("OperationUnknown")
			expect(keys).not.toContain("UnknownOperation")
		}).pipe(Effect.scoped, Effect.provide(Memory.layer(libraryRegistry)))
	)
})
