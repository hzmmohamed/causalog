// U03 (second half): the `causalog` command-line tool against an `Api` served
// in process (`Http.toWebHandler`, no network): `describe`, `run`, `query` and
// `watch`, the URL from a flag, `CAUSALOG_URL` or a stack's outputs, and the exit
// codes (0, 2 for a refusal, 1 otherwise).
import { describe, expect, it, vi } from "@effect/vitest"
import { Console, Effect, Fiber, Layer, Schema, Schema as S, Stream } from "effect"
import { EventStore, Model, Queries } from "causalog"
import { Footprint } from "causalog/store"
import { Memory } from "causalog/memory"
import { DraftEventChain, EventStoreReader } from "causalog/store"
import { readerOf } from "causalog/store/authoring"

import { layerNode, main, urlFromOutputs, type MainOptions } from "../cli/Cli.js"
import { Api, Http } from "../index.js"
import { AddBook, library, libraryRegistry, LoanBook, LoansOf, Titles } from "./fixture.js"
import * as Sound from "./fixture-rules.js"
import * as Weakened from "./fixture-rules-weakened.js"
import * as Defaults from "./fixture-rules-defaults.js"
import * as Answers from "./fixture-answers.js"

import type { EventIdBrand } from "causalog"

const LibraryApi = Api.make(library, {
	expose: { commands: [AddBook, LoanBook], queries: [LoansOf, Titles] },
})

/**
 * A command with a field of each shape Effect writes in OpenAPI: `S.Number` (an `anyOf` with the strings
 * `Infinity`, `-Infinity` and `NaN`), `S.Int` (an integer), optional and nullable numbers (an `anyOf` with null),
 * a boolean, arrays and a string. Its reply is its input, as the Api decoded it.
 */
const probeFields = {
	count: S.Number,
	size: S.Int,
	ratio: S.optional(S.Number),
	limit: S.NullOr(S.Number),
	open: S.Boolean,
	tags: S.Array(S.String),
	scores: S.Array(S.Number),
	label: S.String,
	either: S.optional(S.Union([S.Boolean, S.String])),
	shape: S.optional(S.Union([S.Array(S.Number), S.String])),
}
const Probe = Model.kit(libraryRegistry).Command.make("Probe", {
	description: "Answers its input.",
	offline: true,
	input: probeFields,
	emits: ["BookAdded"],
	reply: S.Struct(probeFields),
	handle: (input, chain) => ({
		chain: chain.add("book", { tag: "BookAdded", payload: { title: input.label }, backlinks: {} }),
		reply: input,
	}),
})
const ProbeApi = Api.make(Model.make("Probe", { events: libraryRegistry, commands: [Probe], queries: [] }), {
	expose: { commands: [Probe], queries: [] },
})

const url = "http://library.test"

/** A model module by path, as `causalog inspect` is given one. */
const modulePath = (file: string) => new URL(file, import.meta.url).pathname
const fixtureModule = modulePath("./fixture.ts")

/** The tool against `api` (of the library's events) on a fresh store: each call's exit code, and what it printed. */
const serveApi = (api: typeof LibraryApi | typeof ProbeApi) =>
	Effect.gen(function* () {
		const web = Http.toWebHandler(api as typeof LibraryApi, Memory.layer(libraryRegistry))
		yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
		const requests: Array<Request> = []
		const fetch: typeof globalThis.fetch = (input, init) => {
			const request = new Request(input, init)
			requests.push(request.clone())
			return web.fetch(request)
		}
		const out: Array<string> = []
		const err: Array<string> = []
		const console: Console.Console = {
			...globalThis.console,
			log: (...args: ReadonlyArray<unknown>) => void out.push(args.join(" ")),
			error: (...args: ReadonlyArray<unknown>) => void err.push(args.join(" ")),
		}
		const cli = (args: ReadonlyArray<string>, options: MainOptions = {}) =>
			Effect.gen(function* () {
				out.length = 0
				err.length = 0
				const code = yield* main(args, { fetch, env: {}, ...options }).pipe(
					Effect.provide(layerNode),
					Effect.provideService(Console.Console, console)
				)
				return { code, out: out.join("\n"), err: err.join("\n") }
			})
		return { cli, out, requests, console, fetch }
	})

const serve = serveApi(LibraryApi)

describe("causalog CLI", () => {
	it.effect("describe lists the exposed commands and queries with their input fields", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const { code, out } = yield* cli(["describe", "--url", url])
			expect(code).toBe(0)
			expect(out).toContain("AddBook(title, member)")
			expect(out).toContain("Add a book, with the member who brought it.")
			expect(out).toContain("LoanBook(book, member)")
			expect(out).toContain("LoansOf(book)")
			expect(out).toContain("Titles()")
			expect(out).not.toContain("ReturnBook")
			expect(out).not.toContain("JoinLibrary")
			expect(out.indexOf("AddBook")).toBeLessThan(out.indexOf("Queries"))
			expect(out.indexOf("LoansOf")).toBeGreaterThan(out.indexOf("Queries"))
		}).pipe(Effect.scoped)
	)

	it.effect("run and query print the answers as JSON", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const added = yield* cli(["run", "AddBook", "--input", '{"title":"Dune","member":"Ada"}', "--url", url])
			expect(added.code).toBe(0)
			const { ids } = JSON.parse(added.out) as { ids: { book: string; member: string } }
			expect(ids.book).toBeTypeOf("string")

			const loaned = yield* cli([
				"run",
				"LoanBook",
				"--input",
				JSON.stringify({ book: ids.book, member: ids.member }),
				"--url",
				url,
			])
			expect(loaned.code).toBe(0)

			const loans = yield* cli(["query", "LoansOf", "--params", JSON.stringify({ book: ids.book }), "--url", url])
			expect(loans.code).toBe(0)
			expect(JSON.parse(loans.out)).toMatchObject({ value: 1 })

			const titles = yield* cli(["query", "Titles", "--url", url])
			expect(titles.code).toBe(0)
			expect(JSON.parse(titles.out)).toMatchObject({ value: ["Dune"] })
		}).pipe(Effect.scoped)
	)

	it.effect("a refusal exits 2 with its tag and message", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const added = yield* cli(["run", "AddBook", "--input", '{"title":"Dune","member":"Ada"}', "--url", url])
			const { ids } = JSON.parse(added.out) as { ids: { book: string; member: string } }
			const loan = ["run", "LoanBook", "--input", JSON.stringify({ book: ids.book, member: ids.member }), "--url", url]
			expect((yield* cli(loan)).code).toBe(0)
			const refused = yield* cli(loan)
			expect(refused.code).toBe(2)
			expect(refused.out).toBe("")
			expect(refused.err).toBe("refused: BookAlreadyLoaned (Book on the shelf): This book is on loan.")
		}).pipe(Effect.scoped)
	)

	it.effect("a refusal without a message exits 2 with its tag and requirement", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			// A server whose refusal carries no message: the tool says what it has.
			const refusing: typeof globalThis.fetch = async () =>
				new Response(JSON.stringify({ _tag: "BookWithdrawn", requirement: "Book not withdrawn", others: [] }), {
					status: 409,
					headers: { "content-type": "application/json" },
				})
			const refused = yield* cli(["run", "LoanBook", "--input", '{"book":"b","member":"m"}', "--url", url], {
				fetch: refusing,
			})
			expect(refused.code).toBe(2)
			expect(refused.err).toBe("refused: BookWithdrawn (Book not withdrawn)")
		}).pipe(Effect.scoped)
	)

	it.effect("other errors exit 1: an input that does not decode, an unknown command, input that is not JSON", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const invalid = yield* cli(["run", "AddBook", "--input", '{"title":1}', "--url", url])
			expect(invalid.code).toBe(1)
			expect(invalid.err).toMatch(/^InputInvalid: /)

			const unknown = yield* cli(["run", "Nope", "--url", url])
			expect(unknown.code).toBe(1)
			expect(unknown.err).toMatch(/^HTTP 404/)

			const notJson = yield* cli(["run", "AddBook", "--input", "{title", "--url", url])
			expect(notJson.code).toBe(1)
			expect(notJson.err).toBe("--input is not JSON: {title")

			const missing = yield* cli(["run", "--url", url])
			expect(missing.code).toBe(1)
		}).pipe(Effect.scoped)
	)

	it.effect("watch prints each answer as it changes, one JSON line each", () =>
		Effect.gen(function* () {
			const { fetch, out, console } = yield* serve
			const fiber = yield* main(["watch", "Titles", "--params", "{}", "--url", url], { fetch, env: {} }).pipe(
				Effect.provide(layerNode),
				Effect.provideService(Console.Console, console),
				Effect.forkScoped
			)
			const lines = (count: number) =>
				Effect.promise(async () => {
					while (out.length < count) await new Promise((resolve) => setTimeout(resolve, 5))
					return out.slice(0, count).map((line) => JSON.parse(line) as { value: unknown; frontier: string })
				})
			const [first] = yield* lines(1)
			expect(first!.value).toEqual([])
			expect(out[0]).not.toContain("\n")

			const response = yield* Effect.promise(() =>
				fetch(`${url}/commands/AddBook`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ title: "Dune", member: "Ada" }),
				})
			)
			expect(response.status).toBe(200)
			const [, second] = yield* lines(2)
			expect(second!.value).toEqual(["Dune"])
			expect(second!.frontier).not.toBe(first!.frontier)
			yield* Fiber.interrupt(fiber)
		}).pipe(Effect.scoped)
	)

	it.effect("the URL comes from --url, else --outputs, else CAUSALOG_URL; --token or CAUSALOG_TOKEN is a bearer header", () =>
		Effect.gen(function* () {
			const { cli, requests } = yield* serve
			expect((yield* cli(["query", "Titles"], { env: { CAUSALOG_URL: url } })).code).toBe(0)

			const files: Record<string, string> = {
				"outputs.json": JSON.stringify({ url: `${url}/` }),
				"nested.json": JSON.stringify({ Company: { url } }),
				"none.json": JSON.stringify({ name: "x" }),
			}
			const readFile = async (path: string) => {
				const text = files[path]
				if (text === undefined) throw new Error("ENOENT")
				return text
			}
			requests.length = 0
			const fromOutputs = yield* cli(["query", "Titles", "--outputs", "outputs.json"], {
				readFile,
				env: { CAUSALOG_URL: "http://elsewhere.test" },
			})
			expect(fromOutputs.code).toBe(0)
			expect(requests[0]!.url).toBe(`${url}/queries/Titles`)
			expect((yield* cli(["query", "Titles", "--outputs", "nested.json"], { readFile })).code).toBe(0)

			const none = yield* cli(["query", "Titles", "--outputs", "none.json"], { readFile })
			expect(none).toMatchObject({ code: 1, err: "--outputs: none.json has no single `url` output" })
			const absent = yield* cli(["query", "Titles", "--outputs", "absent.json"], { readFile })
			expect(absent).toMatchObject({ code: 1, err: "--outputs: cannot read absent.json" })

			const noUrl = yield* cli(["query", "Titles"])
			expect(noUrl).toMatchObject({ code: 1, err: "No URL: pass --url, --outputs <file>, or set CAUSALOG_URL." })

			requests.length = 0
			yield* cli(["query", "Titles", "--url", url, "--token", "secret"])
			yield* cli(["query", "Titles", "--url", url], { env: { CAUSALOG_TOKEN: "from-env" } })
			yield* cli(["query", "Titles", "--url", url])
			expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
				"Bearer secret",
				"Bearer from-env",
				null,
			])
		}).pipe(Effect.scoped)
	)

	it.effect("#364: the URL and token come from CAUSALOG_URL and CAUSALOG_TOKEN", () =>
		Effect.gen(function* () {
			const { cli, requests } = yield* serve

			requests.length = 0
			expect((yield* cli(["query", "Titles"], { env: { CAUSALOG_URL: url } })).code).toBe(0)
			expect(requests.map((request) => request.url)).toEqual([`${url}/queries/Titles`])

			requests.length = 0
			yield* cli(["query", "Titles", "--url", url], { env: { CAUSALOG_TOKEN: "from-env" } })
			expect(requests.map((request) => request.headers.get("authorization"))).toEqual(["Bearer from-env"])

			const oldUrl = yield* cli(["query", "Titles"], { env: { GES_URL: url } })
			expect(oldUrl.code).toBe(1)
			expect(oldUrl.err).toContain("CAUSALOG_URL")

			requests.length = 0
			yield* cli(["query", "Titles", "--url", url], { env: { GES_TOKEN: "x" } })
			expect(requests.map((request) => request.headers.get("authorization"))).toEqual([null])
		}).pipe(Effect.scoped)
	)

	it("urlFromOutputs takes the nearest single `url`", () => {
		expect(urlFromOutputs({ url: "a", api: { url: "b" } })).toBe("a")
		expect(urlFromOutputs({ api: { url: "b" } })).toBe("b")
		expect(urlFromOutputs({ one: { url: "a" }, two: { url: "b" } })).toBeUndefined()
		expect(urlFromOutputs({ one: { url: "a" }, two: { url: "a" } })).toBe("a")
		expect(urlFromOutputs(null)).toBeUndefined()
	})

	it.effect("--help prints the subcommands and exits 0", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const { code, out } = yield* cli(["--help"])
			expect(code).toBe(0)
			for (const name of ["describe", "run", "query", "watch"]) expect(out).toContain(name)
		}).pipe(Effect.scoped)
	)

	// #206: `causalog inspect` over a model module given by path (loaded locally, as `Verify` loads one).

	it.effect("#206: inspect prints a query's sources as a GQL pattern", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const { Query } = Model.kit(libraryRegistry)
			const titles = yield* cli(["inspect", fixtureModule, "Titles"])
			expect(titles.code).toBe(0)
			expect(titles.out).toBe(Query.describe(Titles))
			const loansOf = yield* cli(["inspect", fixtureModule, "LoansOf"])
			expect(loansOf.code).toBe(0)
			expect(loansOf.out).toBe(Query.describe(LoansOf))
			expect(Query.describe(LoansOf)).not.toBe(Query.describe(Titles))
		}).pipe(Effect.scoped)
	)

	it.effect("#206: inspect with parameters lists the events the query folded", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const { Filter } = Model.kit(libraryRegistry)
			const store = yield* Effect.provide(Effect.service(EventStore), Memory.layer(libraryRegistry))
			const seeded = yield* store.append(
				DraftEventChain.create(libraryRegistry)
					.add("dune", { tag: "BookAdded", payload: { title: "Dune" }, backlinks: {} })
					.add("emma", { tag: "BookAdded", payload: { title: "Emma" }, backlinks: {} })
					.add("ada", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })
					.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
					.add("duneToAda", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.dune, member: ctx.refs.ada } }))
					.add("duneToBob", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.dune, member: ctx.refs.bob } }))
					.add("emmaToAda", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.emma, member: ctx.refs.ada } }))
			)
			const everyEvent = yield* Stream.runCollect(yield* store.query(Filter.tag(["BookAdded", "MemberRegistered", "BookLoaned"])))
			expect(everyEvent).toHaveLength(7)

			const sets: Array<ReadonlyArray<string>> = []
			for (const name of ["dune", "emma"] as const) {
				const book = seeded.ids[name] as EventIdBrand<"BookAdded">
				const folded = yield* Stream.runCollect(yield* store.query(LoansOf.sources({ book })))
				expect(folded.length).toBeGreaterThan(0)
				const listed = yield* cli(["inspect", fixtureModule, "LoansOf", "--params", JSON.stringify({ book })], { store: Layer.succeed(EventStore, store) })
				expect(listed.code).toBe(0)
				// An event is listed when one line holds both its id and its tag (other lines may name ids: parameters, backlinks).
				const lines = listed.out.split("\n")
				const isListed = (event: { readonly id: string; readonly tag: string }) =>
					lines.some((line) => line.includes(event.id) && line.includes(event.tag))
				const foldedIds = new Set<string>(folded.map((event) => event.id))
				for (const event of everyEvent) expect(isListed(event)).toBe(foldedIds.has(event.id))
				sets.push([...foldedIds].sort())
			}
			expect(sets[0]).not.toEqual(sets[1])
		}).pipe(Effect.scoped)
	)

	it.effect("#206: inspect --footprints prints the footprint report", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const { code, out } = yield* cli(["inspect", fixtureModule, "--footprints"])
			expect(code).toBe(0)
			expect(out).toBe(yield* Footprint.report(library))
		}).pipe(Effect.scoped)
	)

	it.effect("#206: inspect --verify prints a counterexample DAG in Mermaid, or says there is none", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			/** What the test reads of `@causalog/testing`: `Verify.model` and `Story.fromCounterexample`. */
			interface TestingKit {
				readonly Verify: {
					model(
						model: Model.Model,
						options: typeof Weakened.verify
					): Effect.Effect<unknown, { readonly report: { readonly counterexamples: ReadonlyArray<{ readonly counterexample: { readonly history: ReadonlyArray<unknown> } }> } }>
				}
				readonly Story: {
					fromCounterexample(
						model: Model.Model,
						history: ReadonlyArray<unknown>,
						options: { readonly setup: typeof Weakened.verify.setup }
					): Effect.Effect<{ readonly mermaid: string }>
				}
			}
			const Testing: TestingKit = yield* Effect.promise(() => import("@causalog/testing"))
			const failed = yield* Effect.flip(Testing.Verify.model(Weakened.library, Weakened.verify))
			const example = failed.report.counterexamples[0]!
			const story = yield* Testing.Story.fromCounterexample(Weakened.library, example.counterexample.history, {
				setup: Weakened.verify.setup,
			})
			expect(story.mermaid).toMatch(/^flowchart /)

			const broken = yield* cli(["inspect", modulePath("./fixture-rules-weakened.ts"), "--verify"])
			expect(broken.code).toBe(1)
			expect(broken.out).toContain(story.mermaid)

			const sound = yield* cli(["inspect", modulePath("./fixture-rules.ts"), "--verify"])
			expect(sound.code).toBe(0)
			expect(sound.out).toMatch(/no counterexample/i)
			expect(sound.out).not.toContain("flowchart")
		}).pipe(Effect.scoped),
		// Verify.model runs three times by design (owner, 2026-12-20): 2 s locally, past vitest's 5 s default on CI.
		30_000
	)

	it.effect("inspect --verify on a module with no `verify` export runs Verify.model on its defaults", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			expect("verify" in Defaults).toBe(false)
			const { Verify } = yield* Effect.promise(() => import("@causalog/testing"))
			const failed = yield* Effect.flip(Verify.model(Defaults.library))
			const mermaids = failed.report.counterexamples.map((example) => example.mermaid)
			expect(mermaids.length).toBeGreaterThan(0)

			const broken = yield* cli(["inspect", modulePath("./fixture-rules-defaults.ts"), "--verify"])
			expect(broken.code).toBe(1)
			for (const mermaid of mermaids) expect(broken.out).toContain(mermaid)
			expect(broken.err).toContain("OneOpenLoanPerBook")
		}).pipe(Effect.scoped),
		// Verify.model runs twice on its defaults: 3 s locally, past vitest's 5 s default on CI (as C4).
		30_000
	)

	it.effect("inspect --verify when Verify.model fails with no counterexample prints the report and exits 1", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const failed = yield* cli(["inspect", modulePath("./fixture-rules-no-counterexample.ts"), "--verify"])
			expect(failed.code).toBe(1)
			expect(failed.out).toContain("NoSuchQuery")
			expect(failed.out).toContain("required by construction: no such query in the model")
			expect(failed.out).not.toContain("flowchart")
			expect(failed.err).toBe(
				"Verify.model fails on Library with no counterexample: the report printed above shows the failing section."
			)
		}).pipe(Effect.scoped),
		30_000
	)

	it.effect("#456: inspect --verify refuses a `verify` export with keys Verify.model does not take, naming each", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const refused = yield* cli(["inspect", modulePath("./fixture-rules-old-keys.ts"), "--verify"])
			expect(refused).toEqual({
				code: 1,
				out: "",
				err:
					"inspect --verify: the module's `verify` export has keys Verify.model does not take: " +
					"commands (use `search`; its `budget` is now `maxSequences`), " +
					"replicas.budget (use `replicas.maxBranches`), replicas.seed (use the top-level `seed`), " +
					"walks.seed (use the top-level `seed`), search.budget (use `search.maxSequences`), " +
					"storeLaws.seed (use the top-level `seed`), queries.OpenLoans.footprints, lock.paht, shrink.",
			})
			// The other views do not read `verify`: the module still inspects.
			const footprints = yield* cli(["inspect", modulePath("./fixture-rules-old-keys.ts"), "--footprints"])
			expect(footprints.code).toBe(0)
		}).pipe(Effect.scoped)
	)

	it.effect("inspect --verify without @causalog/testing in the project exits 1 and says it needs it", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			vi.doMock("@causalog/testing", () => {
				throw new Error("Cannot find package '@causalog/testing'")
			})
			const missing = yield* cli(["inspect", modulePath("./fixture-rules.ts"), "--verify"]).pipe(
				Effect.ensuring(Effect.sync(() => vi.doUnmock("@causalog/testing")))
			)
			expect(missing.code).toBe(1)
			expect(missing.out).toBe("")
			expect(missing.err).toMatch(/^inspect --verify needs @causalog\/testing in your project: /)
		}).pipe(Effect.scoped)
	)

	it.effect("inspect takes a module's default export when it is a Model; two Models and no default is an error", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const { Query } = Model.kit(libraryRegistry)
			const byDefault = yield* cli(["inspect", modulePath("./fixture-models-default.ts"), "Titles"])
			expect(byDefault).toMatchObject({ code: 0, out: Query.describe(Titles) })

			const two = yield* cli(["inspect", modulePath("./fixture-models-two.ts"), "Titles"])
			expect(two.code).toBe(1)
			expect(two.err).toMatch(/exports 2 Models \(library, rules\): export the one to inspect as default\.$/)
		}).pipe(Effect.scoped)
	)

	it.effect("inspect: a module with no Model, an unknown query, --params with no store, no view", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const noModel = yield* cli(["inspect", modulePath("../cli/Cli.ts"), "Titles"])
			expect(noModel).toMatchObject({ code: 1 })
			expect(noModel.err).toMatch(/exports no Model\.$/)

			const absent = yield* cli(["inspect", modulePath("./absent.ts"), "Titles"])
			expect(absent.code).toBe(1)
			expect(absent.err).toMatch(/^Cannot load /)

			const unknown = yield* cli(["inspect", fixtureModule, "Nope"])
			expect(unknown).toMatchObject({ code: 1, err: "Library has no query Nope; its queries: LoansOf, Titles." })

			const noStore = yield* cli(["inspect", fixtureModule, "Titles", "--params", "{}"])
			expect(noStore.code).toBe(1)
			expect(noStore.err).toContain("main(args, { store })")

			const badParams = yield* cli(["inspect", fixtureModule, "LoansOf", "--params", '{"book":1}'])
			expect(badParams.code).toBe(1)
			expect(badParams.err).toMatch(/^--params do not decode: /)

			const none = yield* cli(["inspect", fixtureModule])
			expect(none).toMatchObject({ code: 1, err: "inspect: give one of <query>, --footprints or --verify." })
			const two = yield* cli(["inspect", fixtureModule, "--footprints", "--verify"])
			expect(two).toMatchObject({ code: 1, err: "inspect: give one of <query>, --footprints or --verify." })
			const queryAndView = yield* cli(["inspect", fixtureModule, "Titles", "--footprints"])
			expect(queryAndView).toMatchObject({ code: 1, err: "inspect: give one of <query>, --footprints or --verify." })

			for (const view of ["--footprints", "--verify"]) {
				const withParams = yield* cli(["inspect", fixtureModule, view, "--params", "{}"])
				expect(withParams).toMatchObject({
					code: 1,
					out: "",
					err: "inspect: --params goes with <query>, not with --footprints or --verify.",
				})
			}
		}).pipe(Effect.scoped)
	)

	it.effect("inspect --params prints the answer encoded by its schema: an Option as null or its value", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const store = yield* Effect.provide(Effect.service(EventStore), Memory.layer(libraryRegistry))
			const answers = modulePath("./fixture-answers.ts")
			const answerLine = (out: string) => out.split("\n").find((line) => line.startsWith("answer "))
			const inspect = (query: string) => cli(["inspect", answers, query, "--params", "{}"], { store: Layer.succeed(EventStore, store) })

			const empty = yield* inspect("LastTitle")
			expect(empty.code).toBe(0)
			expect(answerLine(empty.out)).toBe("answer    null")

			yield* store.append(
				DraftEventChain.create(libraryRegistry)
					.add("dune", { tag: "BookAdded", payload: { title: "Dune" }, backlinks: {} })
					.add("emma", { tag: "BookAdded", payload: { title: "Emma" }, backlinks: {} })
			)
			for (const query of [Answers.LastTitle, Answers.Shelf]) {
				const answer = yield* Queries.run(query as never, {} as never).pipe(Effect.provideService(EventStoreReader, readerOf(store)))
				const encoded = Schema.encodeUnknownSync(Schema.toCodecJson(query.answer as Schema.Codec<unknown, unknown>))(answer.value)
				const printed = yield* inspect(query.name)
				expect(printed.code).toBe(0)
				expect(answerLine(printed.out)).toBe(`answer    ${JSON.stringify(encoded)}`)
				expect(printed.out).not.toContain("_id")
			}
			const shelf = JSON.parse(answerLine((yield* inspect("Shelf")).out)!.slice("answer    ".length)) as { titles: ReadonlyArray<string>; last: string }
			expect([...shelf.titles].sort()).toEqual(["Dune", "Emma"])
			expect(typeof shelf.last).toBe("string")
		}).pipe(Effect.scoped)
	)

	it.effect("inspect --params when the store fails exits 1 and says so", () =>
		Effect.gen(function* () {
			const { cli } = yield* serve
			const store = yield* Effect.provide(Effect.service(EventStore), Memory.layer(libraryRegistry))
			const unbuilt = yield* cli(["inspect", fixtureModule, "Titles", "--params", "{}"], {
				store: Layer.effect(EventStore, Effect.fail(new Error("the disk is gone"))),
			})
			expect(unbuilt).toMatchObject({ code: 1, out: "", err: "inspect: the store failed: the disk is gone" })

			const unreadable = yield* cli(["inspect", fixtureModule, "Titles", "--params", "{}"], {
				store: Layer.succeed(EventStore, { ...store, query: () => Effect.fail(new Error("the read broke off")) } as never),
			})
			expect(unreadable).toMatchObject({ code: 1, out: "", err: "inspect: the store failed: the read broke off" })
		}).pipe(Effect.scoped)
	)

	it.effect("#460: run takes a flag per input field", () =>
		Effect.gen(function* () {
			const { cli, requests } = yield* serve
			/** The body of each command request sent since `from`, to the command `name`. */
			const sent = (name: string, from: number) =>
				Effect.promise(() =>
					Promise.all(
						requests
							.slice(from)
							.filter((request) => request.method === "POST" && new URL(request.url).pathname === `/commands/${name}`)
							.map((request) => request.text())
					)
				)
			/** Runs the tool and answers its result with the bodies it sent to `name`. */
			const runCommand = (name: string, args: ReadonlyArray<string>) =>
				Effect.gen(function* () {
					const from = requests.length
					const result = yield* cli(["run", name, ...args, "--url", url])
					return { ...result, bodies: yield* sent(name, from) }
				})

			const byFlags = yield* runCommand("AddBook", ["--title", "Dune", "--member", "Ada"])
			expect(byFlags.code).toBe(0)
			const byInput = yield* runCommand("AddBook", ["--input", '{"title":"Dune","member":"Ada"}'])
			expect(byInput.code).toBe(0)
			expect(byFlags.bodies).toHaveLength(1)
			expect(byInput.bodies).toHaveLength(1)
			expect(JSON.parse(byFlags.bodies[0]!)).toEqual(JSON.parse(byInput.bodies[0]!))

			const { ids } = JSON.parse(byFlags.out) as { ids: { book: string; member: string } }
			const loanByFlags = yield* runCommand("LoanBook", ["--book", ids.book, "--member", ids.member])
			expect(loanByFlags.code).toBe(0)
			const loanByInput = yield* runCommand("LoanBook", ["--input", JSON.stringify({ book: ids.book, member: ids.member })])
			expect(loanByFlags.bodies).toHaveLength(1)
			expect(loanByInput.bodies).toHaveLength(1)
			expect(JSON.parse(loanByFlags.bodies[0]!)).toEqual(JSON.parse(loanByInput.bodies[0]!))

			const misspelt = yield* runCommand("AddBook", ["--tittle", "Dune"])
			expect(misspelt.code).toBe(1)
			expect(misspelt.err).toMatch(/\btitle\b/)
			expect(misspelt.err).toMatch(/\bmember\b/)
			expect(misspelt.bodies).toEqual([])

			const both = yield* runCommand("AddBook", ["--input", '{"title":"Dune","member":"Ada"}', "--title", "Dune"])
			expect(both.code).toBe(1)
			expect(both.bodies).toEqual([])
		}).pipe(Effect.scoped)
	)

	/** Runs the tool against `served` and answers its result with the bodies it sent to `/commands/<name>`. */
	const runOn =
		(served: Effect.Success<typeof serve>) =>
		(name: string, args: ReadonlyArray<string>, options?: MainOptions) =>
			Effect.gen(function* () {
				const from = served.requests.length
				const result = yield* served.cli(["run", name, ...args], options)
				const bodies = yield* Effect.promise(() =>
					Promise.all(
						served.requests
							.slice(from)
							.filter((request) => request.method === "POST" && new URL(request.url).pathname === `/commands/${name}`)
							.map((request) => request.text())
					)
				)
				return { ...result, bodies: bodies.map((body) => JSON.parse(body) as unknown) }
			})

	it.effect("#488: a field flag is sent as its OpenAPI schema types it", () =>
		Effect.gen(function* () {
			const run = runOn(yield* serveApi(ProbeApi))
			const given = ["--size", "4", "--open", "true", "--tags", '["a","b"]', "--scores", "[1,2.5]"]
			const typed = ["--count", "3", "--ratio", "0.5", "--limit", "10", "--label", "7"]
			const answered = yield* run("Probe", [...given, ...typed, "--url", url])
			expect(answered.err).toBe("")
			expect(answered.code).toBe(0)
			const sent = { count: 3, size: 4, ratio: 0.5, limit: 10, open: true, tags: ["a", "b"], scores: [1, 2.5], label: "7" }
			expect(answered.bodies).toEqual([sent])
			// The Api decoded each field as its type: the reply is the input.
			expect((JSON.parse(answered.out) as { reply: unknown }).reply).toEqual(sent)

			// A nullable number takes null; an optional one may be left out; a number takes an exponent and a sign.
			const nulled = yield* run("Probe", [...given, "--count", "-1e3", "--limit", "null", "--label", "x", "--url", url])
			expect(nulled.err).toBe("")
			const { ratio: _, ...withoutRatio } = sent
			expect(nulled.bodies).toEqual([{ ...withoutRatio, count: -1000, limit: null, label: "x" }])
			expect((JSON.parse(nulled.out) as { reply: Record<string, unknown> }).reply).not.toHaveProperty("ratio")

			// A value its type cannot read is refused before a request is sent.
			// A value a union branch takes as text. S.Number's document names the strings Infinity, -Infinity and NaN:
			// the tool sends them as written (what the Api then does with them is the Api's).
			const asText = yield* run("Probe", [...given, "--count", "Infinity", "--limit", "-Infinity", "--label", "x", "--url", url])
			expect(asText.err).not.toMatch(/is not a number/)
			expect(asText.bodies).toEqual([{ ...withoutRatio, count: "Infinity", limit: "-Infinity", label: "x" }])
			// A string beside a boolean or an array: the boolean or the JSON when the text reads as one, else the text.
			const unions = [
				[["--either", "true", "--shape", "[1,2]"], { either: true, shape: [1, 2] }],
				[["--either", "maybe", "--shape", "round"], { either: "maybe", shape: "round" }],
				[["--either", "false", "--shape", "7"], { either: false, shape: "7" }],
			] as const
			for (const [args, fields] of unions) {
				const answered = yield* run("Probe", [...given, "--count", "1", "--limit", "null", "--label", "x", ...args, "--url", url])
				const sent = { ...withoutRatio, count: 1, limit: null, label: "x", ...fields }
				expect(answered.err, args.join(" ")).toBe("")
				expect(answered.bodies, args.join(" ")).toEqual([sent])
				expect((JSON.parse(answered.out) as { reply: unknown }).reply, args.join(" ")).toEqual(sent)
			}

			const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
				[["--count", "three"], "--count is not a number: three"],
				[["--count", "0x10"], "--count is not a number: 0x10"],
				[["--ratio", "abc"], "--ratio is not a number: abc"],
				[["--size", "1.5"], "--size is not an integer: 1.5"],
				[["--open", "yes"], "--open is not true or false: yes"],
				[["--tags", "a,b"], "--tags is not JSON: a,b"],
			]
			for (const [args, message] of refusals) {
				const refused = yield* run("Probe", [...args, "--url", url])
				expect(refused, message).toMatchObject({ code: 1, err: message, bodies: [] })
			}
		}).pipe(Effect.scoped)
	)

	it.effect("#488: the tool's own flags are never field flags: url, outputs, token, input, help and version", () =>
		Effect.gen(function* () {
			const served = yield* serve
			const run = runOn(served)
			const book = ["--title", "Dune", "--member", "Ada"]

			const tokened = yield* run("AddBook", [...book, "--token", "secret", "--url", url])
			expect(tokened).toMatchObject({ code: 0, bodies: [{ title: "Dune", member: "Ada" }] })
			expect(served.requests.at(-1)?.headers.get("authorization")).toBe("Bearer secret")

			const outputs = yield* run("AddBook", [...book, "--outputs", "outputs.json"], {
				readFile: (path) => (path === "outputs.json" ? Promise.resolve(JSON.stringify({ url })) : Promise.reject(new Error(path))),
			})
			expect(outputs).toMatchObject({ code: 0, bodies: [{ title: "Dune", member: "Ada" }] })

			// --url is the tool's: without it there is no URL, whatever the fields.
			expect(yield* run("AddBook", book)).toMatchObject({ code: 1, bodies: [] })
			expect((yield* run("AddBook", book)).err).toMatch(/No URL/)

			const both = yield* run("AddBook", [...book, "--input", "{}", "--url", url])
			expect(both).toMatchObject({ code: 1, bodies: [] })
			expect(both.err).toMatch(/not both/)

			for (const flag of ["--help", "--version"]) {
				const shown = yield* run("AddBook", [...book, flag, "--url", url])
				expect(shown, flag).toMatchObject({ code: 0, err: "", bodies: [] })
				expect(shown.out, flag).not.toBe("")
			}
		}).pipe(Effect.scoped)
	)

	it.effect("#488: --x=y, a field given twice, a field with no value, and a command the Api does not have", () =>
		Effect.gen(function* () {
			const run = runOn(yield* serve)

			const inline = yield* run("AddBook", ["--title=Dune", "--member=Ada=Lovelace", "--url", url])
			expect(inline).toMatchObject({ code: 0, bodies: [{ title: "Dune", member: "Ada=Lovelace" }] })
			// Inline, a value may start with --.
			const dashed = yield* run("AddBook", ["--title=--Dune", "--member", "Ada", "--url", url])
			expect(dashed).toMatchObject({ code: 0, bodies: [{ title: "--Dune", member: "Ada" }] })

			const twice = yield* run("AddBook", ["--title", "Dune", "--title=Emma", "--member", "Ada", "--url", url])
			expect(twice).toMatchObject({ code: 1, err: "--title is given twice.", bodies: [] })

			// A field flag with no value: at the end, or before another flag, which it does not take as its value.
			for (const args of [
				["--url", url, "--member", "Ada", "--title"],
				["--member", "Ada", "--title", "--url", url],
				["--member", "Ada", "--title", "--other", "x", "--url", url],
			]) {
				const empty = yield* run("AddBook", args)
				expect(empty, args.join(" ")).toMatchObject({ code: 1, out: "", bodies: [] })
				expect(empty.err, args.join(" ")).toMatch(/^--title needs a value/)
			}

			const missing = yield* run("Shelve", ["--title", "Dune", "--url", url])
			expect(missing).toMatchObject({ code: 1, bodies: [] })
			expect(missing.err).toBe("The Api has no command Shelve: `causalog describe` lists its commands.")
		}).pipe(Effect.scoped)
	)
})
