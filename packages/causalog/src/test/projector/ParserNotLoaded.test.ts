/**
 * `pgsql-parser` (libpg_query compiled to WASM) is loaded only for DDL
 * strings (QL06): building a projector from effect-qb tables, declaring it,
 * turning it into its stored shape (`Tombstone.physical`) and rendering a
 * batch's statements never import it. The module is replaced by a probe that
 * records being imported; a string declaration at the end shows the probe
 * fires.
 *
 * Its own file: vitest isolates modules per file, so nothing imported by
 * another test file has loaded the parser here.
 */
import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import { DateTime, Effect, HashMap } from "effect"
import * as Arr from "effect/Array"

const probe = vi.hoisted(() => ({ loaded: false }))

vi.mock("pgsql-parser", () => {
	probe.loaded = true
	const refuse = () => {
		throw new Error("the parser probe parses nothing")
	}
	return { loadModule: () => Promise.resolve(), parseSync: refuse, deparseSync: refuse }
})

import { combine } from "../../projector/Combine.js"
import { ddl } from "../../projector/Ddl.js"
import * as Declaration from "../../projector/Declaration.js"
import * as Emit from "../../projector/Emit.js"
import { del, upsert } from "../../projector/Intent.js"
import * as Tombstone from "../../projector/Tombstone.js"
import * as Family from "./QbFamily.js"

describe("pgsql-parser is loaded only for DDL strings", () => {
	it.effect("an effect-qb projector is built, declared, stored and emitted without it", () =>
		Effect.gen(function* () {
			const projector = Family.qbProjector()
			const declaration = yield* projector.declaration
			expect(declaration.problems).toEqual([])
			expect(Arr.map(declaration.tables, (t) => t.name)).toEqual(["things", "renames", "seen"])
			const physical = yield* Tombstone.physical(declaration)
			expect(Arr.map(physical.tables, (t) => t.name)).toEqual([
				"things__rows",
				"renames__rows",
				"seen__rows",
			])
			const stamp = { at: DateTime.makeUnsafe(1000), event: "e1" }
			const [segment] = combine([
				upsert("things", { id: "t1" }, { name: "One" }, stamp, {
					group: "name",
					insert: { created_at: stamp.at, updated_at: stamp.at },
				}),
				del("seen", { id: "t2" }, stamp),
			])
			const rendered = yield* Effect.fromResult(
				Emit.render(
					HashMap.fromIterable(Arr.map(declaration.tables, (t) => [t.name, t] as const)),
					segment?._tag === "Data" ? segment.tables : HashMap.empty()
				)
			)
			expect(rendered.length).toBe(2)
			expect(probe.loaded).toBe(false)

			// The probe works: a DDL string loads the parser.
			yield* Declaration.declare([
				Declaration.table("t", ddl`CREATE TABLE t (id TEXT PRIMARY KEY)`),
			])
			expect(probe.loaded).toBe(true)
		})
	)
})
