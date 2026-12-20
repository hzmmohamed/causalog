/**
 * Importing the projector's SQL test harness (`projector/testing.ts`) reads no environment variable (C15): a Worker
 * has no `process`, so a read at import would throw there. `process.env` is replaced by a proxy that records each
 * read while the module is imported: `GES_PG_URL` is not among them, and `enabled()` reads it when it is called.
 *
 * Its own file: vitest isolates modules per file, so the harness is first imported here.
 */
import { afterEach, describe, expect, it } from "vitest"

describe("projector/testing reads no environment variable at import", () => {
	const env = process.env
	afterEach(() => {
		process.env = env
	})

	it("does not read GES_PG_URL while importing; enabled() reads it when called", async () => {
		const reads: Array<string | symbol> = []
		process.env = new Proxy(env, {
			get(target, key) {
				reads.push(key)
				return Reflect.get(target, key)
			},
		})
		const Testing = await import("../../projector/testing.js")
		// The module loader reads its own variables (vite's), so the harness's one is the one looked for.
		expect(reads).not.toContain("GES_PG_URL")
		expect(Testing.enabled()).toBe((env["GES_PG_URL"] ?? "") !== "")
		expect(reads).toContain("GES_PG_URL")
	})
})
