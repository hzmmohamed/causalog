// U02 (second half): the `Api` as MCP tools. An MCP client lists the exposed
// commands and queries, with their descriptions, and calls a command and a
// query; a refusal arrives as a tagged JSON result. Once in memory
// (`McpTest`), once over HTTP (`McpClient`) against the endpoint `toMcp`
// mounts beside the RPC group on the same app.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { McpClient, McpProtocol, McpSchema, McpTest } from "effect/ai"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { Memory } from "causalog/memory"

import { Ai, Api } from "../index.js"
import { AddBook, JoinLibrary, library, LibraryActor, libraryRegistry, LoanBook, LoansOf, Titles } from "./fixture.js"

import { Actor } from "causalog"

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

describe("Ai: confirmation (a proposal, then a person's confirm)", () => {
	const confirming = { confirm: ["LoanBook"] as const }

	it("marks the confirmed command's tool, and leaves the others as they are", () => {
		const toolkit = Ai.toToolkit(LibraryApi, confirming)
		expect(toolkit.tools.LoanBook.description).toMatch(/Needs a person's confirmation/)
		expect(toolkit.tools.AddBook.description).toBe("Add a book, with the member who brought it.")
	})

	it.effect("the tool proposes and appends nothing; confirm runs exactly it, once", () =>
		Effect.gen(function* () {
			const client = yield* McpTest.makeClient(Ai.mcpTools(LibraryApi, confirming), {
				protocols: Ai.defaultMcpProtocols,
			})
			const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			const proposed = yield* client.callTool({ name: "LoanBook", arguments: ids })
			const { proposal } = proposed.structuredContent as {
				proposal: { id: string; command: string; plan: { events: Array<{ tag: string }> } }
			}
			expect(proposal.command).toBe("LoanBook")
			expect(proposal.plan.events.map((event) => event.tag)).toEqual(["BookLoaned"])
			const loans = () => client.callTool({ name: "LoansOf", arguments: { book: ids.book } })
			expect(((yield* loans()).structuredContent as { value: number }).value).toBe(0)

			const ran = (yield* Ai.confirm(LibraryApi, proposal.id)) as { ids: Record<string, string> }
			expect(Object.keys(ran.ids)).toEqual(["loan"])
			expect(((yield* loans()).structuredContent as { value: number }).value).toBe(1)
			// Taken once.
			const again = yield* Effect.flip(Ai.confirm(LibraryApi, proposal.id))
			expect(again).toMatchObject({ _tag: "ProposalNotFound", id: proposal.id })
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	)

	it.effect("a refused plan is the tool's tagged result, and nothing is proposed", () =>
		Effect.gen(function* () {
			const client = yield* McpTest.makeClient(Ai.mcpTools(LibraryApi, confirming), {
				protocols: Ai.defaultMcpProtocols,
			})
			const added = yield* client.callTool({ name: "AddBook", arguments: { title: "Metis", member: "Mary" } })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			const proposed = yield* client.callTool({ name: "LoanBook", arguments: ids })
			const { proposal } = proposed.structuredContent as { proposal: { id: string } }
			yield* Ai.confirm(LibraryApi, proposal.id)
			const refused = yield* client.callTool({ name: "LoanBook", arguments: ids })
			expect(refused.isError).toBe(true)
			expect(errorInfo(refused)).toEqual({ kind: "failure", tag: "RequirementFailed" })
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	)
})

describe("Ai: catalogue mode", () => {
	const catalogue = { mode: "catalogue", confirm: ["LoanBook"] } as const

	it("is two tools, whatever the Api exposes", () => {
		expect(Object.keys(Ai.toToolkit(LibraryApi, catalogue).tools)).toEqual(["find_operations", "run_operation"])
	})

	it.effect("finds operations with their input schema, and runs them by name (confirmation applies)", () =>
		Effect.gen(function* () {
			const client = yield* McpTest.makeClient(Ai.mcpTools(LibraryApi, catalogue), {
				protocols: Ai.defaultMcpProtocols,
			})
			const found = yield* client.callTool({ name: "find_operations", arguments: { query: "loan a book" } })
			const operations = found.structuredContent as Array<{ name: string; kind: string; input: { type: string } }>
			expect(operations[0]).toMatchObject({ name: "LoanBook", kind: "command", input: { type: "object" } })

			const run = (name: string, input: unknown) =>
				client.callTool({ name: "run_operation", arguments: { name, inputJson: JSON.stringify(input) } })
			const added = yield* run("AddBook", { title: "Metis", member: "Mary" })
			const { ids } = added.structuredContent as { ids: { book: string; member: string } }
			const proposed = yield* run("LoanBook", ids)
			expect((proposed.structuredContent as { proposal: { command: string } }).proposal.command).toBe("LoanBook")
			const loans = yield* run("LoansOf", { book: ids.book })
			expect((loans.structuredContent as { value: number }).value).toBe(0)
			const unknown = yield* run("BurnBooks", {})
			expect(unknown.isError).toBe(true)
		}).pipe(Effect.scoped, Effect.provide([Memory.layer(libraryRegistry), Ai.Proposals.layerMemory]))
	)
})
