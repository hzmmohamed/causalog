/**
 * #370 (AU-7): the root entry claims only what the core enforces. `Access` names an authorization policy that
 * nothing enforces yet, so it leaves the root; its file stays for the release that enforces one.
 */
import { existsSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

describe("#370: the root entry", () => {
	it.fails("#370: the root does not claim Access", async () => {
		const keys = Object.keys(await import("../index.js"))
		expect({
			access: keys.includes("Access"),
			actor: keys.includes("Actor"),
			authentication: keys.includes("Authentication"),
			accessFile: existsSync(join(import.meta.dirname, "..", "access", "Access.ts")),
		}).toEqual({ access: false, actor: true, authentication: true, accessFile: true })
	})
})
