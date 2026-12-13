/**
 * Typed intents from effect-qb tables (QL06): `QbTable.Rows` stands in for the
 * generated rows of `Rows.render`. A wrong table or column, a value of the
 * wrong type (a `timestamptz` column takes `DateTime.Utc`), a key that is not
 * the key, a delta on a column that is not numeric and a group the options do
 * not declare do not compile; nor does a `.table(Table.make(…))` the builder's
 * typed rows do not name.
 */
import { DateTime } from "effect"
import { Column, Table } from "effect-qb"

import * as Registry from "../../Registry.js"
import { Projector } from "../../projector/Builder.js"
import type { Stamp } from "../../projector/Intent.js"
import type * as QbTable from "../../projector/qb/QbTable.js"
import type { FamilyRows } from "./QbFamily.js"
import * as Family from "./QbFamily.js"

const I = Projector.intents<FamilyRows>()
const at: Stamp = { at: DateTime.makeUnsafe(0), event: "e" }

export const ok = [
	I.upsert("things", { id: "a" }, { name: "x" }, at, {
		group: "name",
		insert: { created_at: at.at, note: null },
	}),
	I.upsert("renames", { thing_id: "a" }, { latest: "x" }, at, { group: "rename", insert: {} }),
	I.insert("seen", { id: "a" }, { thing_id: "a" }, at),
	I.delta("things", { id: "a" }, { size: 2 }, "e"),
	I.del("things", { id: "a" }, at),
]

// The row is `Table.SelectOf`'s, over the columns `Table.InsertOf` writes.
export const row: QbTable.RowOf<typeof Family.things> = {
	id: "a",
	name: "x",
	size: 1,
	note: null,
	created_at: at.at,
	updated_at: at.at,
}

// @ts-expect-error a table the projector does not declare
export const wrongTable = I.del("nothings", { id: "a" }, at)

// @ts-expect-error a column the table does not have
export const wrongColumn = I.upsert("things", { id: "a" }, { nam: "x" }, at, { group: "name" })

// @ts-expect-error a column of the wrong type
export const wrongType = I.upsert("things", { id: "a" }, { size: "big" }, at, { group: "size" })

export const wrongTime = I.upsert("things", { id: "a" }, { name: "x" }, at, {
	group: "name",
	// @ts-expect-error a timestamptz column takes DateTime.Utc
	insert: { created_at: "2026-01-01" },
})

// @ts-expect-error the key is (id), not (name)
export const wrongKey = I.del("things", { name: "x" }, at)

// @ts-expect-error a delta on a column that is not numeric
export const notNumeric = I.delta("things", { id: "a" }, { name: 1 }, "e")

// @ts-expect-error a group the options do not declare
export const wrongGroup = I.upsert("things", { id: "a" }, { name: "x" }, at, { group: "nope" })

// The builder with typed rows takes only the tables they name.
const registry = Registry.define({ T: { Happened: { payload: {}, oneFactPer: [] } } })
const other = Table.make("other", { id: Column.text().pipe(Column.primaryKey) })
export const named = Projector.for(registry).rows<FamilyRows>().table(Family.seen)
// @ts-expect-error `other` is not one of the rows' tables
export const unnamed = Projector.for(registry).rows<FamilyRows>().table(other)
