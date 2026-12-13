/**
 * The intent property tests' table `t` declared with effect-qb (QL06, T36c):
 * the Postgres emit test (`graph-eventstore-postgres`,
 * `src/test/projector/Emit.pg.test.ts`) runs its histories against it as
 * well as against the DDL string, so both emitters (string statements and
 * effect-qb plans) are held to `ModelTable`. Declared here because
 * `effect-qb` is this package's dependency.
 */
import { Column, Query, Table } from "effect-qb"

import * as QbTable from "../../projector/qb/QbTable.js"

/** Two stamped groups (`name`, `basis` with a default), insert-only columns, a touch column. */
export const t = Table.make("t", {
	id: Column.text().pipe(Column.primaryKey),
	name: Column.text().pipe(Column.nullable),
	basis: Column.text().pipe(Column.nullable, Column.default(Query.literal("none"))),
	created_at: Column.int().pipe(Column.nullable),
	defined_by: Column.text().pipe(Column.nullable),
	updated_at: QbTable.timestamptz().pipe(Column.nullable),
})
