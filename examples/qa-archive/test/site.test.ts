import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { beforeAll, describe, expect, it } from "vitest"
import { Cursors } from "../src/import/Cursors.ts"
import { importSite } from "../src/import/Import.ts"
import { route, type SiteOptions } from "../src/site/Router.ts"
import { makeNewestQuestions } from "../src/stages/1-qa/queries.ts"
import { after, fixtures } from "./support/store.ts"
import { Actor } from "causalog"
import { Memory } from "causalog/memory"
import { Layer } from "effect"
import { registryAt } from "../src/model.ts"

const site: SiteOptions = { stage: 1, site: "coffee.stackexchange.com" }

/** One memory store with the fixtures imported, shared by the tests: they only read. */
let store: Layer.Layer<any>
beforeAll(async () => {
	const context = await Effect.runPromise(
		Effect.gen(function* () {
			const context = yield* Layer.build(Memory.layer(registryAt(1)))
			yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() }).pipe(Actor.asSystem("import"), Effect.provide(context))
			return context
		}).pipe(Effect.scoped) as Effect.Effect<any>
	)
	store = Layer.succeedContext(context)
})

const get = async (path: string, options: SiteOptions = site) => {
	const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`))
	const answer = await Effect.runPromise(route(request, options).pipe(Effect.provide(store)) as Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>>)
	if (Option.isNone(answer)) return undefined
	const web = HttpServerResponse.toWeb(answer.value)
	return { status: web.status, html: await web.text() }
}

describe("the site", () => {
	it("the question page shows the thread in one column, with a cost chip per section", async () => {
		const page = await get("/q/10")
		expect(page?.status).toBe(200)
		const html = page!.html
		expect(html).toContain("How fine should I grind for a moka pot?")
		const order = ["The body as first asked.", "Use <code>fine</code> &amp; even.", "Slightly coarser than espresso."].map((s) => html.indexOf(s))
		expect(order.every((i) => i > 0)).toBe(true)
		expect([...order].sort((a, b) => a - b)).toEqual(order)
		expect(html.match(/<span class="chip">lineage<\/span>/g)).toHaveLength(2)
		expect(html).toMatch(/>3 queries · [\d.]+ ms<\/b>/)
		expect(html).toContain("2 answers")
	})

	it("every page carries the credit line and links the original post", async () => {
		for (const path of ["/", "/q/10", "/tags/espresso", "/users/1", "/tags", "/built"]) {
			const page = await get(path)
			expect(page?.status, path).toBe(200)
			expect(page!.html, path).toContain("From the coffee site of the Stack Exchange network, under CC BY-SA 4.0. Each post links its original and its author.")
		}
		const question = (await get("/q/10"))!.html
		expect(question).toContain('href="https://coffee.stackexchange.com/q/10"')
		expect(question).toContain('href="https://coffee.stackexchange.com/a/11"')
		expect(question).toContain('href="https://coffee.stackexchange.com/users/1"')
		expect(question).toContain("Ada Roaster")
	})

	it("the bar shows the stage", async () => {
		expect((await get("/"))!.html).toContain("Stage 1 of 6 · questions and answers")
	})

	it("a deleted owner reads 'a deleted user'", async () => {
		const html = (await get("/q/20"))!.html
		expect(html).toContain("a deleted user")
		// The Community user owns answer 21: it stands for no one, so it reads the same.
		expect(html.match(/a deleted user/g)!.length).toBeGreaterThanOrEqual(2)
	})

	it("text is escaped", async () => {
		const html = (await get("/q/20"))!.html
		expect(html).toContain("Is &lt;script&gt; in a title shown as text?")
		expect(html).not.toContain("<script>")
		expect(html).toContain("Write &quot;/&gt; and it still reads.")
	})

	it("a tag past its bound shows the newest N, not an error", async () => {
		const page = await get("/tags/espresso", { ...site, queries: { NewestQuestions: makeNewestQuestions(2) } })
		expect(page?.status).toBe(200)
		expect(page!.html).toMatch(/showing the newest \d+/)
	})

	it("unknown paths fall through", async () => {
		expect(await get("/queries/NewestQuestions")).toBeUndefined()
		expect(await get("/openapi.json")).toBeUndefined()
	})

	it("a question that isn't there answers 404", async () => {
		expect((await get("/q/999"))?.status).toBe(404)
	})
})
