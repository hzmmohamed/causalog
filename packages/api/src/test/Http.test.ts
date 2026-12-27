// U02 (first half): the `Api` as plain HTTP with an OpenAPI document. Commands
// and queries answer over HTTP; a refusal answers with its catalogue status and
// tagged JSON; `/openapi.json` matches its snapshot, and a request built from
// the document alone (path and body schema) is answered as the document says.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect } from "effect"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { AddBook, JoinLibrary, library, LibraryActor, libraryRegistry, LoanBook, LoansOf, Titles } from "./fixture.js"

import { Actor, Model, QueryBoundExceeded } from "causalog"

const memberFromHeader: Api.RequestContext<Actor.Identifier> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, Actor.test({ name: headers["x-member"] ?? "nobody" })))

const LibraryApi = Api.withRequestContext(
	Api.make(library, {
		expose: { commands: [AddBook, LoanBook, JoinLibrary], queries: [LoansOf, Titles] },
	}),
	memberFromHeader
)

/** A web `fetch` serving `LibraryApi` over plain HTTP against a fresh store, disposed with the scope. */
const serve = Effect.gen(function* () {
	const web = Api.toWebHandler(LibraryApi, Memory.layer(libraryRegistry))
	yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
	const call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
		Effect.promise(async () => {
			const response = await web.fetch(
				new Request(`http://library.test${path}`, {
					method,
					headers: { "content-type": "application/json", ...headers },
					...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
				})
			)
			const text = await response.text()
			return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) }
		})
	return {
		call,
		post: (path: string, body?: unknown, headers?: Record<string, string>) => call("POST", path, body, headers),
		get: (path: string, headers?: Record<string, string>) =>
			Effect.promise(() => web.fetch(new Request(`http://library.test${path}`, { headers }))),
	}
})

type Json = Record<string, any>

/** The Server-Sent Events of a streaming response, read one at a time. */
const events = (response: Response) => {
	const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
	let buffer = ""
	const next = Effect.promise(async () => {
		while (!buffer.includes("\n\n")) {
			const { value, done } = await reader.read()
			if (done) throw new Error("the stream ended")
			buffer += value
		}
		const end = buffer.indexOf("\n\n")
		const block = buffer.slice(0, end)
		buffer = buffer.slice(end + 2)
		const fields = Object.fromEntries(
			block.split("\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()])
		)
		return { id: fields.id as string | undefined, event: fields.event as string, data: JSON.parse(fields.data!) }
	})
	return { next, close: Effect.promise(() => reader.cancel()) }
}

/** Follows a `$ref` into the document's components. */
const resolve = (document: Json, schema: Json): Json =>
	typeof schema.$ref === "string"
		? resolve(document, schema.$ref.split("/").slice(1).reduce((node: Json, key: string) => node[key], document))
		: schema

/** A value of a JSON schema, built from the schema alone (the types this document uses). */
const sample = (document: Json, schema: Json, name: string): unknown => {
	const resolved = resolve(document, schema)
	switch (resolved.type) {
		case "object":
			return Object.fromEntries(
				(resolved.required ?? []).map((key: string) => [key, sample(document, resolved.properties[key], key)])
			)
		case "string":
			return `${name} from the document`
		case "number":
		case "integer":
			return 1
		case "boolean":
			return true
		default:
			// An empty struct: any value but null.
			if (resolved.not?.type === "null") return {}
			throw new Error(`sample: no value for ${JSON.stringify(resolved)}`)
	}
}

describe("Http (U02)", () => {
	it("generates /openapi.json: its snapshot", async () => {
		const document = Api.openApi(LibraryApi)
		await expect(`${JSON.stringify(document, null, "\t")}\n`).toMatchFileSnapshot("./__snapshots__/openapi.json")
	})

	it("documents a command's answer: ids by name, all in chain order, appended, position", () => {
		const document = Api.openApi(LibraryApi) as unknown as Json
		const schema = document.paths["/commands/AddBook"].post.responses["200"].content["application/json"].schema
		expect(schema.required).toEqual(["ids", "all", "appended", "position"])
		expect(schema.properties.ids).toEqual({ type: "object", additionalProperties: { type: "string" } })
		expect(schema.properties.all).toEqual({ type: "array", items: { type: "string" } })
		expect(schema.properties.appended).toEqual({ type: "array", items: { type: "string" } })
	})

	it("documents only the exposed commands and queries, with their descriptions and catalogue statuses", () => {
		const document = Api.openApi(LibraryApi) as unknown as Json
		expect(Object.keys(document.paths).sort()).toEqual([
			"/commands/AddBook",
			"/commands/JoinLibrary",
			"/commands/LoanBook",
			"/queries/LoansOf",
			"/queries/LoansOf/watch",
			"/queries/Titles",
			"/queries/Titles/watch",
		])
		// A query's watch: a GET answering Server-Sent Events (U03).
		const watch = document.paths["/queries/LoansOf/watch"].get
		expect(Object.keys(watch.responses["200"].content)).toEqual(["text/event-stream"])
		expect(watch.parameters.map((parameter: Json) => parameter.name)).toEqual(["params", "after", "from"])
		expect(document.info).toMatchObject({ title: "Library", version: "0.1.0" })
		const loan = document.paths["/commands/LoanBook"].post
		expect(loan.description).toBe("Loan a book to a member.")
		expect(Object.keys(loan.responses).sort()).toEqual(["200", "400", "401", "409", "503"])
		// A query's description is its `description` field, then its sources and fold as Cypher/GQL (QL07).
		expect(document.paths["/queries/LoansOf"].post.description).toBe(
			"How many times a book was loaned.\n\n```cypher\n" +
				"MATCH (e:BookLoaned)-[:book]->(:BookAdded {id: $book})\nRETURN count(e)\n```"
		)
		expect(document.paths["/queries/Titles"].post.description).toBe(
			"Every book's title, in the order they were added.\n\n```cypher\n" +
				"MATCH (e:BookAdded)\nRETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript\n```"
		)
		// A query refused beyond its bound answers 422 (#202); its watch is not refused.
		expect(Object.keys(document.paths["/queries/LoansOf"].post.responses).sort()).toEqual(["200", "400", "401", "422", "503"])
		expect(Object.keys(document.paths["/queries/LoansOf/watch"].get.responses).sort()).toEqual(["200", "400", "401", "503"])
		// The same value every time: a stack can publish it as an Output.
		expect(Api.openApi(LibraryApi)).toEqual(document)
		expect(Api.toHttpApi(LibraryApi)).toBe(Api.toHttpApi(LibraryApi))
	})

	it.effect("serves /openapi.json beside the endpoints", () =>
		Effect.gen(function* () {
			const { call } = yield* serve
			const served = yield* call("GET", "/openapi.json")
			expect(served.status).toBe(200)
			expect(served.body).toEqual(Api.openApi(LibraryApi))
		}).pipe(Effect.scoped)
	)

	it.effect("answers a request generated from the document as the document says", () =>
		Effect.gen(function* () {
			const { post } = yield* serve
			const document = Api.openApi(LibraryApi) as unknown as Json
			const [path, item] = Object.entries(document.paths as Json).find(
				([, item]) => item.post?.operationId?.endsWith("AddBook")
			)!
			const operation = item.post
			const body = sample(document, operation.requestBody.content["application/json"].schema, "field")
			expect(body).toEqual({ title: "title from the document", member: "member from the document" })

			const answer = yield* post(path, body)
			expect(answer.status).toBe(200)
			const documented = resolve(document, operation.responses["200"].content["application/json"].schema)
			for (const key of documented.required) expect(answer.body).toHaveProperty(key)
			expect(answer.body.all).toHaveLength(2)

			const query = document.paths["/queries/Titles"].post
			const titles = yield* post("/queries/Titles", sample(document, query.requestBody.content["application/json"].schema, "field"))
			expect(titles.status).toBe(200)
			expect(titles.body.value).toEqual(["title from the document"])
		}).pipe(Effect.scoped)
	)

	it.effect("runs commands and queries; a refusal answers with its catalogue status and tagged JSON", () =>
		Effect.gen(function* () {
			const { call, post } = yield* serve
			const added = yield* post("/commands/AddBook", { title: "Seeing Like a State", member: "Mary" })
			expect(added.status).toBe(200)
			// `ids` by the name given in the chain, `all` in chain order, `appended` what this call stored.
			const { book, member } = added.body.ids
			expect(added.body.all).toEqual([book, member])
			expect(added.body.appended).toEqual([book, member])


			const loaned = yield* post("/commands/LoanBook", { book, member })
			expect(loaned.status).toBe(200)
			expect(loaned.body.all).toHaveLength(1)
			expect(Object.keys(loaned.body.ids)).toEqual(["loan"])

			const refused = yield* post("/commands/LoanBook", { book, member })
			expect(refused.status).toBe(409)
			expect(refused.body).toMatchObject({
				_tag: "BookAlreadyLoaned",
				requirement: "Book on the shelf",
				others: [],
			})

			const invalid = yield* post("/commands/LoanBook", { book: 42, member })
			expect(invalid.status).toBe(400)
			expect(invalid.body._tag).toBe("InputInvalid")

			const notJson = yield* post("/commands/LoanBook", "{ not json")
			expect(notJson.status).toBe(400)
			expect(notJson.body._tag).toBe("InputInvalid")

			const loans = yield* post("/queries/LoansOf", { book })
			expect(loans.status).toBe(200)
			expect(loans.body.value).toBe(1)
			expect(loans.body.frontier).toBeDefined()

			const badParams = yield* post("/queries/LoansOf", { book: 42 })
			expect(badParams.status).toBe(400)
			expect(badParams.body._tag).toBe("InputInvalid")

			// Not exposed: no endpoint.
			const hidden = yield* post("/commands/ReturnBook", { loan: loaned.body.ids[0] })
			expect(hidden.status).toBe(404)
			expect((yield* call("GET", "/commands/AddBook")).status).toBe(404)
		}).pipe(Effect.scoped)
	)

	it.effect("watches a query as Server-Sent Events: an answer per change, its id the frontier (U03)", () =>
		Effect.gen(function* () {
			const { post, get } = yield* serve
			const added = yield* post("/commands/AddBook", { title: "Seeing Like a State", member: "Mary" })
			const { book, member } = added.body.ids
			const watchUrl = (query: string) => `/queries/LoansOf/watch?${query}`
			const params = new URLSearchParams({ params: JSON.stringify({ book }) })

			const response = yield* get(watchUrl(params.toString()))
			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toContain("text/event-stream")
			const stream = events(response)
			const first = yield* stream.next
			// The default event type: an `EventSource`'s `onmessage` receives it.
			expect(first.event ?? "message").toBe("message")
			expect(first.data.value).toBe(0)
			expect(first.id).toBe(first.data.frontier)

			// An append the query does not read emits nothing; a loan does.
			yield* post("/commands/AddBook", { title: "Metis", member: "Tom" })
			const loaned = (yield* post("/commands/LoanBook", { book, member })).body
			const second = yield* stream.next
			expect(second.data).toEqual({ value: 1, frontier: loaned.position })
			expect(second.id).toBe(loaned.position)
			yield* stream.close

			// Resuming from an answer held (`from`, or the `Last-Event-ID` an `EventSource` sends on reconnect):
			// a change since it is answered at once.
			const after = new URLSearchParams({ params: JSON.stringify({ book }) })
			const caughtUp = events(yield* get(watchUrl(after.toString()), { "last-event-id": first.id! }))
			expect((yield* caughtUp.next).data).toEqual({ value: 1, frontier: loaned.position })
			yield* caughtUp.close
			after.set("from", first.id!)
			const byParam = events(yield* get(watchUrl(after.toString())))
			expect((yield* byParam.next).id).toBe(loaned.position)
			yield* byParam.close

			// Parameters that do not decode answer 400 before any event.
			const bad = yield* get(watchUrl(new URLSearchParams({ params: JSON.stringify({ book: 42 }) }).toString()))
			expect(bad.status).toBe(400)
			expect(((yield* Effect.promise(() => bad.json())) as Json)._tag).toBe("InputInvalid")
		}).pipe(Effect.scoped)
	)

	it.effect("runs the request-context middleware with the request's HTTP headers", () =>
		Effect.gen(function* () {
			const { post } = yield* serve
			const joined = yield* post("/commands/JoinLibrary", {}, { "x-member": "Ada" })
			expect(joined.status).toBe(200)
			expect(joined.body.reply).toEqual({ name: "Ada" })
		}).pipe(Effect.scoped)
	)

	it.effect("answers a query refused beyond its bound with 422 and its tagged JSON (#202)", () =>
		Effect.gen(function* () {
			const { Query, Filter } = Model.kit(libraryRegistry)
			const CountedTitles = Query.make("CountedTitles", {
				description: "How many books were added, refused beyond two.",
				params: {},
				sources: () => Filter.tag("BookAdded"),
				fold: (f) => f.count(),
				bound: { events: 2 },
			})
			const bounded = Model.make("Library", { events: libraryRegistry, commands: [AddBook], queries: [CountedTitles] })
			const web = Api.toWebHandler(
				Api.make(bounded, { expose: { commands: [AddBook], queries: [CountedTitles] } }),
				Memory.layer(libraryRegistry)
			)
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const post = (path: string, body: unknown) =>
				Effect.promise(async () => {
					const response = await web.fetch(
						new Request(`http://library.test${path}`, {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify(body),
						})
					)
					const text = await response.text()
					return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) }
				})
			for (const title of ["One", "Two"])
				expect((yield* post("/commands/AddBook", { title, member: "Mary" })).status).toBe(200)
			const answered = yield* post("/queries/CountedTitles", {})
			expect(answered.status).toBe(200)
			expect(answered.body.value).toBe(2)
			expect((yield* post("/commands/AddBook", { title: "Three", member: "Mary" })).status).toBe(200)
			const refused = yield* post("/queries/CountedTitles", {})
			expect(refused.status).toBe(422)
			expect(refused.body).toMatchObject({ _tag: "QueryBoundExceeded", query: "CountedTitles", bound: 2 })
		}).pipe(Effect.scoped)
	)

	it.effect("fails a query's RPC procedure beyond its bound with QueryBoundExceeded, decoded by the client (#202)", () =>
		Effect.gen(function* () {
			const { Query, Filter } = Model.kit(libraryRegistry)
			const CountedTitles = Query.make("CountedTitles", {
				description: "How many books were added, refused beyond one.",
				params: {},
				sources: () => Filter.tag("BookAdded"),
				fold: (f) => f.count(),
				bound: { events: 1 },
			})
			const bounded = Api.make(
				Model.make("Library", { events: libraryRegistry, commands: [AddBook], queries: [CountedTitles] }),
				{ expose: { commands: [AddBook], queries: [CountedTitles] } }
			)
			const web = Api.toWebHandler(bounded, Memory.layer(libraryRegistry))
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const client = yield* Api.clientHttp(bounded, {
				baseUrl: "http://library.test/",
				fetch: ((input: RequestInfo | URL, init?: RequestInit) => web.fetch(new Request(input, init))) as typeof fetch,
			})
			yield* client.AddBook({ title: "One", member: "Mary" })
			expect((yield* client.CountedTitles({})).value).toBe(1)
			yield* client.AddBook({ title: "Two", member: "Mary" })
			const refused = yield* Effect.flip(client.CountedTitles({}))
			expect(refused).toBeInstanceOf(QueryBoundExceeded)
			expect(refused).toMatchObject({ _tag: "QueryBoundExceeded", query: "CountedTitles", bound: 1 })
		}).pipe(Effect.scoped)
	)

	it("leaves out a group with nothing exposed", () => {
		const document = Api.openApi(Api.make(library, { expose: { queries: [Titles] } })) as unknown as Json
		expect(Object.keys(document.paths)).toEqual(["/queries/Titles", "/queries/Titles/watch"])
		// An Api exposing nothing has a group of no procedures, which `Api.Any` does not admit (on main too, once bound).
		expect(Object.keys(Api.openApi(Api.make(library, { expose: {} }) as unknown as Api.Any).paths)).toEqual([])
	})
})

describe("#500: the query's answer over HTTP", () => {
	it.effect.fails("#500: a query's answer travels as its value and its position", () =>
		Effect.gen(function* () {
			const { post, get } = yield* serve
			const added = yield* post("/commands/AddBook", { title: "Seeing Like a State", member: "Mary" })
			const { book, member } = added.body.ids

			// The watch, opened before the loan: its first answer is at the head.
			const params = new URLSearchParams({ params: JSON.stringify({ book }) })
			const stream = events(yield* get(`/queries/LoansOf/watch?${params.toString()}`))
			const first = yield* stream.next
			expect(Object.keys(first.data).sort()).toEqual(["position", "value"])
			expect(first.data.value).toBe(0)
			expect(typeof first.data.position).toBe("string")
			expect(first.id).toBe(first.data.position)

			const loaned = yield* post("/commands/LoanBook", { book, member })
			expect(loaned.status).toBe(200)
			expect((yield* stream.next).data).toEqual({ value: 1, position: loaned.body.position })
			yield* stream.close

			const loans = yield* post("/queries/LoansOf", { book })
			expect(loans.status).toBe(200)
			expect(loans.body).toEqual({ value: 1, position: loaned.body.position })
			expect("frontier" in loans.body).toBe(false)

			// The document says the same.
			const document = Api.openApi(LibraryApi) as unknown as Json
			const answer = resolve(document, document.paths["/queries/LoansOf"].post.responses["200"].content["application/json"].schema)
			expect(Object.keys(answer.properties)).toContain("position")
			expect(Object.keys(answer.properties)).not.toContain("frontier")
		}).pipe(Effect.scoped)
	)
})
