// U01 (second half): the typed clients of an `Api`, over HTTP against the
// `fetch` serving it and in process against its handlers, answer the same; a
// refusal arrives as its catalogue tag; request-context middleware gives a
// command that uses the `Actor` the value the request supplied.
import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, DateTime, Effect, Exit, Stream } from "effect"
import { Memory } from "causalog/memory"
import { DraftEventChain } from "causalog/store"

import { Api, httpStatusOf } from "../index.js"
import { AddBook, JoinLibrary, library, LibraryActor, libraryRegistry, LoanBook, LoansOf, OpenLoans, Titles } from "./fixture.js"

import { Actor, AppendConflicted, Commands, EventStore, InputInvalid, Model } from "causalog"
import type { EventIdBrand } from "causalog"

const { Requirement } = Model.kit(libraryRegistry)

/** The actor is the member the request names in `x-member`. */
const memberFromHeader: Api.RequestContext<Actor.Actor> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, Actor.test({ app: { name: headers["x-member"] ?? "nobody" } })))

const LibraryApi = Api.withRequestContext(
	Api.make(library, {
		expose: { commands: [AddBook, LoanBook, JoinLibrary], queries: [LoansOf, Titles] },
	}),
	memberFromHeader
)

type Rpcs = Api.RpcsOf<typeof LibraryApi>
type Client = Api.InProcessClient<Rpcs, any>

/** One scenario, run through a client: what each step answered, without its fresh ids. */
const scenario = (client: Client) =>
	Effect.gen(function* () {
		const added = yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })
		const { book, member } = added.ids
		const loaned = yield* client.LoanBook({ book, member })
		const refused = yield* Effect.flip(client.LoanBook({ book, member }))
		const invalid = yield* Effect.flip(client.LoanBook({ book: 42, member } as never))
		const joined = yield* client.JoinLibrary({})
		const loans = yield* client.LoansOf({ book })
		const titles = yield* client.Titles({})
		// A watch's first answer is the one-shot answer at the same head (U03).
		const [watched] = yield* client["LoansOf.watch"]({ params: { book } }).pipe(Stream.take(1), Stream.runCollect)
		expect(watched).toEqual(loans)
		return {
			added: { ids: added.all.length, inserted: added.appended.length, reply: added.reply },
			loaned: { ids: loaned.all.length, position: typeof loaned.position, reply: loaned.reply },
			refused: {
				tag: refused._tag,
				status: httpStatusOf(refused),
				requirement: refused._tag === "BookAlreadyLoaned" ? refused.requirement : undefined,
				others: refused._tag === "BookAlreadyLoaned" ? refused.others : [],
			},
			invalid: { isInvalidInput: invalid instanceof InputInvalid, status: httpStatusOf(invalid) },
			joined: joined.reply,
			loans: loans.value,
			titles: titles.value,
		}
	})

/** A web `fetch` serving `LibraryApi` against a fresh store, disposed with the scope. */
const serve = Effect.gen(function* () {
	const web = Api.toWebHandler(LibraryApi, Memory.layer(libraryRegistry))
	yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
	return ((input: RequestInfo | URL, init?: RequestInit) =>
		web.fetch(new Request(input, init))) as typeof globalThis.fetch
})

const overHttp = Effect.gen(function* () {
	const fetch = yield* serve
	const client = yield* Api.clientHttp(LibraryApi, {
		baseUrl: "http://library.test/",
		headers: { "x-member": "Ada" },
		fetch,
	})
	return yield* scenario(client as unknown as Client)
}).pipe(Effect.scoped)

const inProcess = scenario(Api.clientInProcess(LibraryApi, { headers: { "x-member": "Ada" } })).pipe(
	Effect.provide(Memory.layer(libraryRegistry))
)

describe("Api clients (U01)", () => {
	it.effect("clientHttp and clientInProcess answer the same; a refusal arrives as its catalogue tag", () =>
		Effect.gen(function* () {
			const http = yield* overHttp
			const local = yield* inProcess
			expect(http).toEqual(local)
			expect(http).toEqual({
				added: { ids: 2, inserted: 2, reply: undefined },
				loaned: { ids: 1, position: "string", reply: undefined },
				refused: {
					tag: "BookAlreadyLoaned",
					status: 409,
					requirement: "Book on the shelf",
					others: [],
				},
				invalid: { isInvalidInput: true, status: 400 },
				joined: { name: "Ada" },
				loans: 1,
				titles: ["Seeing Like a State"],
			})
		})
	)

	it.effect("over HTTP, a refusal decodes to its class", () =>
		Effect.gen(function* () {
			const fetch = yield* serve
			const client = yield* Api.clientHttp(LibraryApi, { baseUrl: "http://library.test", fetch })
			const { ids: byName } = yield* client.AddBook({ title: "Metis", member: "Mary" })
			yield* client.LoanBook({ book: byName.book, member: byName.member })
			const refused = yield* Effect.flip(client.LoanBook({ book: byName.book, member: byName.member }))
			expect(refused.constructor.name).toBe("BookAlreadyLoaned")
			expect(Requirement.isRefusal(refused)).toBe(true)
			expect(refused).toMatchObject({ _tag: "BookAlreadyLoaned", requirement: "Book on the shelf" })
		}).pipe(Effect.scoped)
	)
})

describe("request-context middleware (U01, T33)", () => {
	it.effect("over HTTP, a command using the Actor gets the value each request supplied", () =>
		Effect.gen(function* () {
			const fetch = yield* serve
			const ada = yield* Api.clientHttp(LibraryApi, {
				baseUrl: "http://library.test",
				headers: { "x-member": "Ada" },
				fetch,
			})
			expect((yield* ada.JoinLibrary({})).reply).toEqual({ name: "Ada" })
			// Headers of one call: the middleware sees each call's own.
			const client = yield* Api.clientHttp(LibraryApi, { baseUrl: "http://library.test", fetch })
			const asGrace = yield* client.JoinLibrary({}, { headers: { "x-member": "Grace" } })
			expect(asGrace.reply).toEqual({ name: "Grace" })
			const asLin = yield* client.JoinLibrary({}, { headers: { "x-member": "Lin" } })
			expect(asLin.reply).toEqual({ name: "Lin" })
		}).pipe(Effect.scoped)
	)

	it.effect("in process, the client's headers are the request's", () =>
		Effect.gen(function* () {
			const grace = Api.clientInProcess(LibraryApi, { headers: { "x-member": "Grace" } })
			expect((yield* grace.JoinLibrary({})).reply).toEqual({ name: "Grace" })
			const anonymous = Api.clientInProcess(LibraryApi)
			expect((yield* anonymous.JoinLibrary({})).reply).toEqual({ name: "nobody" })
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("without middleware, the caller provides the Actor", () =>
		Effect.gen(function* () {
			const bare = Api.make(library, { expose: { commands: [JoinLibrary] } })
			const client = Api.clientInProcess(bare)
			const joined = yield* client.JoinLibrary({}).pipe(Actor.provide(Actor.test({ app: { name: "Lin" } })))
			expect(joined.reply).toEqual({ name: "Lin" })
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("a later middleware runs first; the earlier one's services win", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const outer = Api.withRequestContext(LibraryApi, ({ procedure }) =>
				Effect.sync(() => {
					seen.push(procedure)
					return Context.make(LibraryActor, Actor.test({ app: { name: "outer" } }))
				})
			)
			const joined = yield* Api.clientInProcess(outer, { headers: { "x-member": "Ada" } }).JoinLibrary({})
			expect(joined.reply).toEqual({ name: "Ada" })
			expect(seen).toEqual(["JoinLibrary"])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("a defect in the middleware reaches the caller with no detail", () =>
		Effect.gen(function* () {
			const broken = Api.withRequestContext(
				Api.make(library, { expose: { commands: [JoinLibrary] } }),
				() => Effect.die(new Error("the token store is down"))
			)
			const exit = yield* Effect.exit(Api.clientInProcess(broken).JoinLibrary({}))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.squash(exit.cause)).toBe("Internal error")
			}
		}).pipe(
			Effect.provide(Memory.layer(libraryRegistry)),
			Actor.provide(Actor.test({ app: { name: "unused" } }))
		)
	)
})

/**
 * A conflict to send over a client (#496): a loan whose handler lands
 * another member's loan of the same book, and its return, on every attempt,
 * so each append conflicts with the `OpenLoans` it pinned and the book stays
 * on the shelf. The return is dated after its loan, so `OpenLoans`' fold
 * never sees them tie.
 */
let borrowers = 0
const RacingLoan = Model.kit(libraryRegistry).Command.make("RacingLoan", {
	description: "Loan a book while another loan of it races every attempt.",
	offline: false,
	input: { book: LoanBook.inputSchema.fields.book, member: LoanBook.inputSchema.fields.member },
	requires: (input) => [
		Requirement.make("Book on the shelf", {
			over: OpenLoans,
			holds: (loans) => loans.length === 0,
			otherwise: Requirement.refuse("BookAlreadyLoaned", "This book is on loan."),
		}).for({ book: input.book as EventIdBrand<"BookAdded"> }),
	],
	emits: ["BookLoaned"],
	retryOnConflict: 2,
	handle: (input, chain) =>
		Effect.gen(function* () {
			const book = input.book as EventIdBrand<"BookAdded">
			const store = yield* EventStore.for(libraryRegistry)
			const at = Date.UTC(2026, 0, 1) + (borrowers += 1) * 2_000
			yield* Effect.orDie(
				store.append(
					DraftEventChain.make(libraryRegistry)
						.add("member", { tag: "MemberRegistered", payload: { name: `borrower ${borrowers}` }, backlinks: {} })
						.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book, member: ctx.refs.member }, occurredAt: DateTime.makeUnsafe(at) }))
						.add("return", (ctx) => ({ tag: "BookReturned", payload: {}, backlinks: { loan: ctx.refs.loan }, occurredAt: DateTime.makeUnsafe(at + 1_000) }))
				)
			)
			return chain.add("loan", {
				tag: "BookLoaned",
				payload: {},
				backlinks: { book, member: input.member as EventIdBrand<"MemberRegistered"> },
			})
		}),
})

const RacingApi = Api.withRequestContext(
	Api.make(Model.make("RacingLibrary", { events: libraryRegistry, commands: [AddBook, LoanBook, RacingLoan], queries: [] }), {
		expose: { commands: [AddBook, LoanBook, RacingLoan] },
	}),
	memberFromHeader
)

describe("A command's failures over a client (#496)", () => {
	it.effect("#496: a refusal and a conflict fail over a client as they fail in process", () =>
		Effect.gen(function* () {
			const refusal = { _tag: "BookAlreadyLoaned", requirement: "Book on the shelf", message: "This book is on loan.", others: [] }

			// In process: what Commands.run fails with.
			const here = yield* Effect.gen(function* () {
				const { ids } = yield* Commands.run(AddBook, { title: "Seeing Like a State", member: "Mary" })
				yield* Commands.run(LoanBook, ids)
				const refused = yield* Effect.flip(Commands.run(LoanBook, ids))
				// Another book, on the shelf: only its append conflicts.
				const other = (yield* Commands.run(AddBook, { title: "Metis", member: "Mary" })).ids
				const conflict = yield* Effect.flip(Commands.run(RacingLoan, { book: other.book, member: other.member }))
				return { refused, conflict }
			}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
			expect(here.refused).toMatchObject(refusal)
			expect(here.conflict).toMatchObject({ _tag: "AppendConflicted", attempts: 3 })

			// Over the in-process client: the same tags and fields, and the refusal caught by its name.
			yield* Effect.gen(function* () {
				const client = Api.clientInProcess(RacingApi, { headers: { "x-member": "Ada" } })
				const { ids } = yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })
				yield* client.LoanBook(ids)
				expect(yield* Effect.flip(client.LoanBook(ids))).toMatchObject(refusal)
				const again = client.LoanBook(ids)
				const recovered: Effect.Effect<unknown, unknown, Effect.Services<typeof again>> = Effect.catchTag(again, "BookAlreadyLoaned", (error) => Effect.succeed(error.requirement))
				expect(yield* recovered).toBe("Book on the shelf")
				const other = (yield* client.AddBook({ title: "Metis", member: "Mary" })).ids
				expect(yield* Effect.flip(client.RacingLoan({ book: other.book, member: other.member }))).toMatchObject({
					_tag: "AppendConflicted",
					attempts: 3,
				})
			}).pipe(Effect.provide(Memory.layer(libraryRegistry)))

			// Over HTTP: the refusal and the conflict are each a 409, as on main, with its tagged JSON.
			yield* Effect.gen(function* () {
				const web = Api.toWebHandler(RacingApi, Memory.layer(libraryRegistry))
				yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
				const post = (path: string, body: unknown) =>
					Effect.promise(async () => {
						const response = await web.fetch(
							new Request(`http://library.test${path}`, {
								method: "POST",
								headers: { "content-type": "application/json", "x-member": "Ada" },
								body: JSON.stringify(body),
							})
						)
						return { status: response.status, body: (await response.json()) as Record<string, unknown> }
					})
				const added = yield* post("/commands/AddBook", { title: "Seeing Like a State", member: "Mary" })
				const { book, member } = added.body["ids"] as { book: string; member: string }
				expect((yield* post("/commands/LoanBook", { book, member })).status).toBe(200)
				const refused = yield* post("/commands/LoanBook", { book, member })
				expect(refused).toMatchObject({ status: 409, body: refusal })
				const other = (yield* post("/commands/AddBook", { title: "Metis", member: "Mary" })).body["ids"] as { book: string; member: string }
				const conflict = yield* post("/commands/RacingLoan", { book: other.book, member: other.member })
				expect(conflict).toMatchObject({ status: 409, body: { _tag: "AppendConflicted", attempts: 3 } })
			}).pipe(Effect.scoped)

			const api = yield* Effect.promise(() => import("../index.js"))
			expect(Object.keys(api)).not.toContain("ConflictRetryExhausted")
			expect(Object.keys(api)).not.toContain("RequirementFailed")
		})
	)
})

/**
 * A server whose model grew a refusal its clients' model does not declare
 * yet: its `LoanBook` refuses a withdrawn book, with a name the older
 * client's `LoanBook` never lists.
 */
const Withdrawn = Requirement.make("Book not withdrawn", {
	over: OpenLoans,
	holds: () => false,
	otherwise: Requirement.refuse("BookWithdrawn", "This book was withdrawn."),
})
const NewerLoanBook = Model.kit(libraryRegistry).Command.make("LoanBook", {
	description: "Loan a book to a member, unless it was withdrawn.",
	offline: false,
	input: { book: LoanBook.inputSchema.fields.book, member: LoanBook.inputSchema.fields.member },
	requires: (input) => [Withdrawn.for({ book: input.book as EventIdBrand<"BookAdded"> })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: {
				book: input.book as EventIdBrand<"BookAdded">,
				member: input.member as EventIdBrand<"MemberRegistered">,
			},
		}),
})
const NewerApi = Api.withRequestContext(
	Api.make(Model.make("NewerLibrary", { events: libraryRegistry, commands: [AddBook, NewerLoanBook], queries: [] }), {
		expose: { commands: [AddBook, NewerLoanBook] },
	}),
	memberFromHeader
)

/** `api`'s typed HTTP client, its requests served by `server` against a fresh store. */
const clientOf = <A extends Api.Any>(api: A, server: Api.Any) =>
	Effect.gen(function* () {
		const web = Api.toWebHandler(server, Memory.layer(libraryRegistry))
		yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
		const fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
			web.fetch(new Request(input, init))) as typeof globalThis.fetch
		return yield* Api.clientHttp(api, { baseUrl: "http://library.test/", headers: { "x-member": "Ada" }, fetch })
	})

describe("a command's failures over the RPC client (#496)", () => {
	it.effect("a refusal the client's model does not declare still arrives as a refusal", () =>
		Effect.gen(function* () {
			const client = yield* clientOf(LibraryApi, NewerApi)
			const { ids } = yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })
			const refused = yield* Effect.flip(client.LoanBook(ids))
			expect(refused).toMatchObject({
				_tag: "BookWithdrawn",
				requirement: "Book not withdrawn",
				message: "This book was withdrawn.",
				others: [],
			})
			expect(httpStatusOf(refused)).toBe(409)
		}).pipe(Effect.scoped)
	)

	it.effect("a conflict past the retries arrives as AppendConflicted", () =>
		Effect.gen(function* () {
			const client = yield* clientOf(RacingApi, RacingApi)
			const other = (yield* client.AddBook({ title: "Metis", member: "Mary" })).ids
			const conflict = yield* Effect.flip(client.RacingLoan({ book: other.book, member: other.member }))
			expect(conflict).toBeInstanceOf(AppendConflicted)
			expect(conflict).toMatchObject({ _tag: "AppendConflicted", command: "RacingLoan", attempts: 3, reads: ["OpenLoans"] })
			expect(httpStatusOf(conflict)).toBe(409)
		}).pipe(Effect.scoped)
	)
})
