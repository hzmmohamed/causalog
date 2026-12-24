/**
 * #497 (G3e, RG-7): `Registry.define` refuses a definition with one tagged `RegistryInvalid` that lists
 * every problem it found, and repeats at run time the checks its type makes (`"content"` needs an actor).
 */
import { expect, it } from "@effect/vitest"
import { Schema as S } from "effect"

import * as Registry from "../Registry.js"

/** What `define` throws; a `define` that does not throw fails the test. */
const thrownBy = (define: () => unknown): unknown => {
	try {
		define()
	} catch (error) {
		return error
	}
	throw new Error("expected Registry.define to throw")
}

/** A problem's text: itself if a string, its message if it has one, otherwise the record as JSON (its string fields). */
const textOf = (problem: unknown): string =>
	typeof problem === "string"
		? problem
		: typeof (problem as { readonly message?: unknown }).message === "string"
			? (problem as { readonly message: string }).message
			: JSON.stringify(problem)

it.fails("#497: Registry.define refuses with one RegistryInvalid listing every problem", () => {
	// Two problems in two tags: an actor key that names no backlink, and a payload field and a backlink of one name.
	const twoProblems = thrownBy(() =>
		Registry.define({
			Lending: {
				BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
				BookShelved: {
					payload: {},
					backlinks: { book: "BookAdded" },
					actor: ["librarian"],
					oneFactPer: ["book"],
				},
				BookStamped: { payload: { book: S.String }, backlinks: { book: "BookAdded" }, oneFactPer: ["book"] },
			},
		} as never)
	)
	expect(twoProblems).toMatchObject({ _tag: "RegistryInvalid" })
	const problems = (twoProblems as { readonly problems: ReadonlyArray<unknown> }).problems
	expect(problems).toHaveLength(2)
	expect(problems.filter((problem) => textOf(problem).includes("BookShelved"))).toHaveLength(1)
	expect(problems.filter((problem) => textOf(problem).includes("BookStamped"))).toHaveLength(1)
	const message = (twoProblems as { readonly message: string }).message
	expect(message).toContain("BookShelved")
	expect(message).toContain("BookStamped")

	// `"content"` without an actor: refused by the type, and now when it runs.
	const contentWithoutActor = thrownBy(() =>
		Registry.define({ Notes: { NoteTaken: { payload: { text: S.String }, oneFactPer: "content" } } } as never)
	)
	expect(contentWithoutActor).toMatchObject({ _tag: "RegistryInvalid" })
	const [only, ...rest] = (contentWithoutActor as { readonly problems: ReadonlyArray<unknown> }).problems
	expect(rest).toEqual([])
	expect(textOf(only)).toContain("NoteTaken")
	expect(textOf(only)).toMatch(/actor/i)
	const onlyMessage = (contentWithoutActor as { readonly message: string }).message
	expect(onlyMessage).toContain("NoteTaken")
	expect(onlyMessage).toMatch(/actor/i)
})
