// docs-site/guide/serve.md: the Api of `src/api.ts` over the memory store, called over HTTP.
import { afterAll, describe, expect, it } from "vitest"

import { memoryHandler } from "../src/api.ts"

const handler = memoryHandler()
afterAll(() => handler.dispose())

// #region call
const post = async (path: string, body: unknown) => {
	const response = await handler.fetch(
		new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		})
	)
	return { status: response.status, body: (await response.json()) as any }
}
// #endregion call

describe("serve", () => {
	it("runs commands and queries over HTTP, and refuses with the requirement's error", async () => {
		const book = (await post("/commands/BookAdded", { title: "Seeing Like a State", isbn: "978-0300078152" })).body.ids.bookAdded
		const mary = (await post("/commands/MemberRegistered", { name: "Mary" })).body.ids.memberRegistered
		const ali = (await post("/commands/MemberRegistered", { name: "Ali" })).body.ids.memberRegistered

		// #region http
		const loaned = await post("/commands/LoanBook", { book, member: mary, day: "2026-12-14" })
		// 200 { "ids": { "loan": "bciq…" }, "appended": ["bciq…"], "position": "…", … }
		const refused = await post("/commands/LoanBook", { book, member: ali, day: "2026-12-14" })
		// 409 { "_tag": "RequirementFailed", "requirementName": "BookIsAvailable",
		//       "errorTypeName": "BookAlreadyLoaned", "message": "This book is on loan.", … }
		const loans = await post("/queries/LoansOfMember", { member: mary })
		// 200 { "value": [{ "loan": "bciq…", "book": "bciq…" }], "frontier": "…" }
		// #endregion http
		expect(loaned.status).toBe(200)
		expect(refused.status).toBe(409)
		expect(refused.body).toMatchObject({
			_tag: "RequirementFailed",
			requirementName: "BookIsAvailable",
			errorTypeName: "BookAlreadyLoaned",
			message: "This book is on loan.",
		})
		expect(loans.body.value).toEqual([{ loan: loaned.body.ids.loan, book }])
	})

	it("describes itself in OpenAPI", async () => {
		const response = await handler.fetch(new Request("http://localhost/openapi.json"))
		const spec = (await response.json()) as { readonly paths: Record<string, unknown> }
		expect(Object.keys(spec.paths).sort()).toEqual([
			"/commands/BookAdded",
			"/commands/LoanBook",
			"/commands/MemberRegistered",
			"/commands/ReturnBook",
			"/queries/EverLoaned",
			"/queries/EverLoaned/watch",
			"/queries/LoanReturned",
			"/queries/LoanReturned/watch",
			"/queries/LoansOfBook",
			"/queries/LoansOfBook/watch",
			"/queries/LoansOfMember",
			"/queries/LoansOfMember/watch",
		])
	})
})
