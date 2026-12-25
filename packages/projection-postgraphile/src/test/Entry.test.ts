/**
 * `@causalog/projection-postgraphile`'s root: it loads on its own, exports namespaces only, and its `SmartTags`
 * are projection-postgres's own (one copy of the module, so a layer built with either is the same).
 */
import { describe, expect, it } from "vitest"

describe("@causalog/projection-postgraphile", () => {
	it("loads alone and exports SmartTags, as a namespace", async () => {
		const root = await import("@causalog/projection-postgraphile")
		expect(Object.keys(root)).toEqual(["SmartTags"])
		const { SmartTags } = root
		expect(typeof SmartTags).toBe("object")
		expect(typeof SmartTags.lint).toBe("function")
		expect(typeof SmartTags.declare).toBe("function")
	})

	it("its SmartTags are projection-postgres's, not a copy", async () => {
		const { SmartTags } = await import("@causalog/projection-postgraphile")
		const kit = await import("@causalog/projection-postgres/internal")
		expect(SmartTags.lint).toBe(kit.lint)
		expect(SmartTags.declare).toBe(kit.declare)
		expect(SmartTags.split).toBe(kit.split)
	})
})
