/**
 * The intent algebra imports only `effect` (T37): `Intent.ts`, `Combine.ts`
 * and `internal/ModelTable.ts`, and every module they import, name no SQL
 * client, so a reducer (QL03b) or a renderer (QL06) can use them without
 * one. The intents that carry SQL live in `SqlIntent.ts`.
 */
import { readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const projector = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const ROOTS = ["Intent.ts", "Combine.ts", "internal/ModelTable.ts"]

/** `effect` and its modules, but not its SQL or unstable ones. */
const allowed = (specifier: string) =>
	specifier === "effect" || /^effect\/(?!sql\b|unstable\b)[A-Za-z]+$/.test(specifier)

const specifiers = (file: string): ReadonlyArray<string> =>
	Array.from(
		readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\b[^"']*?from\s+["']([^"']+)["']/gm),
		(m) => m[1] ?? ""
	)

/** Every module the roots reach through relative imports, with what each imports from outside. */
const closure = (): ReadonlyMap<string, ReadonlyArray<string>> => {
	const seen = new Map<string, ReadonlyArray<string>>()
	const visit = (file: string): void => {
		if (seen.has(file)) return
		const all = specifiers(file)
		seen.set(file, all.filter((s) => !s.startsWith(".")))
		for (const s of all.filter((s) => s.startsWith(".")))
			visit(resolve(dirname(file), s.replace(/\.js$/, ".ts")))
	}
	for (const root of ROOTS) visit(resolve(projector, root))
	return seen
}

describe("the intent algebra", () => {
	it("imports only effect, in every module it reaches", () => {
		const modules = closure()
		const outside = Array.from(modules).flatMap(([file, external]) =>
			external.filter((s) => !allowed(s)).map((s) => `${relative(projector, file)}: ${s}`)
		)
		expect(outside).toEqual([])
		expect(Array.from(modules.keys(), (f) => relative(projector, f)).sort()).toEqual([
			"Combine.ts",
			"Intent.ts",
			"internal/ModelTable.ts",
		])
	})

	it("the check sees an SQL import", () => {
		expect(specifiers(resolve(projector, "../../projection-postgres/src/SqlIntent.ts"))).toContain("effect/sql/SqlClient")
		expect(allowed("effect/sql/SqlClient")).toBe(false)
		expect(allowed("effect/Array")).toBe(true)
	})
})
