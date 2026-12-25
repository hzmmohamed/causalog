/**
 * The projector's errors named by the rule (#523, F-1): the projection packages' entries export each by its new
 * name, and none by its old one. The packages depend on the core, not it on them, so each entry is loaded by
 * relative source path as `import(/* @vite-ignore *\/ specifier)` (batch 5's N13): vite resolves a literal
 * specifier when it transforms the file, and a computed one only when the import runs.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url))

/** An entry of a projection package, by its source path from the repository's root. */
const sourceEntry = (path: string): string => pathToFileURL(join(ROOT, path)).href

/** Each public entry of the projection packages. */
const ENTRIES = [
	"packages/projection/src/index.ts",
	"packages/projection/src/internal/index.ts",
	"packages/projection-postgres/src/index.ts",
	"packages/projection-postgres/src/qb/index.ts",
	"packages/projection-postgres/src/testing.ts",
	"packages/projection-postgres/src/internal/index.ts",
	"packages/projection-postgraphile/src/index.ts",
	"packages/projection-hosting/src/index.ts",
]

/** The names an entry exports: its own keys, and the keys of each namespace it exports. */
const namesOf = (entry: Readonly<Record<string, unknown>>): ReadonlyArray<string> =>
	Object.entries(entry).flatMap(([key, value]) =>
		Object.prototype.toString.call(value) === "[object Module]" ? [key, ...Object.keys(value as object)] : [key]
	)

/** The part of `@causalog/projection-postgres`'s `Parse` this test calls. */
interface ParseNamespace {
	readonly parseDeclaration: (text: string) => Effect.Effect<unknown, { readonly _tag: string }>
}

describe("the projector's errors (#523)", () => {
	it.effect.fails("#523: the projector's errors are named by the rule", () =>
		Effect.gen(function* () {
			const names: Array<string> = []
			for (const path of ENTRIES) {
				const specifier = sourceEntry(path)
				const entry = (yield* Effect.promise(() => import(/* @vite-ignore */ specifier))) as Record<string, unknown>
				names.push(...namesOf(entry))
			}
			for (const name of [
				"ProjectorHandlerThrew",
				"ProjectorStepRolledBack",
				"DdlUnparsable",
				"DeclarationDrifted",
				"DeclarationUnreadable",
				"ProjectorRowRefused",
				"ProjectorLeaseLost",
				"ProjectorEventPoisoned",
				"LookupTableUndeclared",
				"UnitNotInteractive",
				"UnitIncomplete",
			]) {
				expect(names).toContain(name)
			}
			for (const name of [
				"ApplyFailed",
				"StepFailed",
				"DdlParseError",
				"DeclarationDriftError",
				"DeclarationError",
				"EmitError",
				"ProjectorLeaseLostError",
				"ProjectorPoisonError",
				"LookupError",
				"ReadFreshnessConfigError",
			]) {
				expect(names).not.toContain(name)
			}

			const postgresSpecifier = sourceEntry("packages/projection-postgres/src/index.ts")
			const postgres = (yield* Effect.promise(() => import(/* @vite-ignore */ postgresSpecifier))) as { readonly Parse: ParseNamespace }
			const unparsable = yield* Effect.flip(postgres.Parse.parseDeclaration("DROP TABLE x"))
			expect(unparsable._tag).toBe("DdlUnparsable")
		})
	)
})
