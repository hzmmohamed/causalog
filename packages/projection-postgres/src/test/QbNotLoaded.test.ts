/**
 * effect-qb is an optional peer: the roots of `@causalog/projection-postgres`
 * and `@causalog/projection-hosting` import, and a projector declared with
 * DDL strings is declared, stored and emitted, without loading it. effect-qb's
 * three modules are wrapped in probes that record being imported and return
 * the real module. Declaring an effect-qb table at the end shows the probes
 * fire, and that the effect-qb statement renderers are registered.
 *
 * Its own file: vitest isolates modules per file, so nothing imported by
 * another test file has loaded effect-qb here. `dist-smoke` checks the built
 * entries with effect-qb unresolvable.
 */
import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import { DateTime, Effect, HashMap } from "effect"
import * as Arr from "effect/Array"

const probe = vi.hoisted(() => ({ loaded: [] as Array<string> }))

vi.mock("effect-qb", async (importOriginal) => {
	probe.loaded.push("effect-qb")
	return await importOriginal()
})
vi.mock("effect-qb/postgres", async (importOriginal) => {
	probe.loaded.push("effect-qb/postgres")
	return await importOriginal()
})
vi.mock("effect-qb/sqlite", async (importOriginal) => {
	probe.loaded.push("effect-qb/sqlite")
	return await importOriginal()
})

const stamp = { at: DateTime.makeUnsafe(1000), event: "e1" }

describe("effect-qb is loaded only for effect-qb tables", () => {
	it.effect("the roots import, and a DDL-string projector is declared, stored and emitted, without it", () =>
		Effect.gen(function* () {
			const root = yield* Effect.promise(() => import("../index.js"))
			const hosting = yield* Effect.promise(() => import("../../../projection-hosting/src/index.js"))
			const { Combine, Ddl, Intent } = yield* Effect.promise(() => import("@causalog/projection"))
			expect(Object.keys(root)).toEqual(expect.arrayContaining(["Builder", "Declaration", "Emit", "Warm"]))
			expect(Object.keys(hosting)).toEqual(expect.arrayContaining(["Drain", "ReadFreshness"]))
			expect(probe.loaded).toEqual([])

			const declaration = yield* root.Declaration.declare([
				root.Declaration.table(
					"things",
					Ddl.ddl`CREATE TABLE things (
						id TEXT PRIMARY KEY,
						name TEXT NOT NULL,
						created_at TIMESTAMPTZ NOT NULL
					)`,
					{ lww: ["name"] }
				),
			])
			expect(declaration.problems).toEqual([])
			const physical = yield* root.Tombstone.physical(declaration)
			expect(Arr.map(physical.tables, (t) => t.name)).toEqual(["things__rows"])
			const [segment] = Combine.combine([
				Intent.upsert("things", { id: "t1" }, { name: "One" }, stamp, {
					group: "name",
					insert: { created_at: stamp.at },
				}),
				Intent.del("things", { id: "t2" }, { at: DateTime.makeUnsafe(2000), event: "e2" }),
			])
			const rendered = yield* Effect.fromResult(
				root.Emit.render(
					HashMap.fromIterable(Arr.map(declaration.tables, (t) => [t.name, t] as const)),
					segment?._tag === "Data" ? segment.tables : HashMap.empty()
				)
			)
			expect(rendered.length).toBe(2)
			expect(probe.loaded).toEqual([])

			// The probes work: an effect-qb table loads effect-qb when it is declared,
			// and its model finds the effect-qb statement renderers.
			const Family = yield* Effect.promise(() => import("./QbFamily.js"))
			expect(probe.loaded).toContain("effect-qb")
			const QbLoaded = yield* Effect.promise(() => import("../qb/QbLoaded.js"))
			const qbDeclaration = yield* Family.qbProjector().declaration
			expect(qbDeclaration.problems).toEqual([])
			expect(Arr.map(qbDeclaration.tables, (t) => t.source)).toEqual(["effect-qb", "effect-qb", "effect-qb"])
			expect(QbLoaded.statements()).toBeDefined()
		})
	)
})
