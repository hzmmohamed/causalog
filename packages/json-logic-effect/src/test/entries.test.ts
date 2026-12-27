// The two entries' functions: the root's `JsonLogic` namespace
// (`namespace.ts`) and the `json-logic-effect/JsonLogic` entry
// (`JsonLogic.ts`) are two export lists kept by hand, so they are checked to
// hold the same functions, the same objects.
import { describe, expect, it } from "vitest"

import * as Entry from "../JsonLogic.js"
import { JsonLogic } from "../index.js"
import * as Namespace from "../namespace.js"

describe("the JsonLogic entries", () => {
	it("the root's namespace and json-logic-effect/JsonLogic export the same functions", () => {
		const keys = Object.keys(Entry).sort()
		expect(Object.keys(Namespace).sort()).toEqual(keys)
		expect(Object.keys(JsonLogic).sort()).toEqual(keys)
		for (const key of keys) {
			expect((JsonLogic as Record<string, unknown>)[key], key).toBe((Entry as Record<string, unknown>)[key])
		}
	})
})
