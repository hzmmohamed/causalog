/**
 * Watermark rows: invented rows Stack Exchange put into some dumps to trace where they are copied. The importer
 * leaves them out and counts them under `skipped.watermark`.
 *
 * What is known, from the dump's community rather than from Stack Exchange (there is no official statement):
 *
 * - The 2025-06-30 dump ("v1"): two posts in `Posts.xml` only, a question with `Id="1000000001"` and an answer with
 *   `Id="1000000010"`, both owned by the Community user (`OwnerUserId="-1"`, `Score="1"`), dated 2025-06-01, and
 *   absent from `PostHistory.xml`. Their title, body and tags vary by site. Matched by `Id`: their other values are
 *   ordinary ones.
 *   https://github.com/LunarWatcher/se-data-dump-transformer/blob/master/docs/meta/Known%20watermarks.md
 *   https://academictorrents.com/details/53d504734619bc57bf4f4ec81fdf2a2536b3b501
 * - The 2025-12-31 dump: none has been identified.
 *   https://academictorrents.com/details/0d1d597fa7809f0e85f127b5eb3088219ddbad39
 *   https://archive.org/details/stackexchange_20251231
 *
 * More can be listed without a code change in `data/watermarks.json`, as `{ "<table>": [<Id>, …] }`.
 */
import { existsSync, readFileSync } from "node:fs"
import type { Row } from "./Rows.ts"

/** The known watermark rows' `Id`s, by table. */
export const KNOWN: Readonly<Record<string, ReadonlyArray<number>>> = {
	Posts: [1000000001, 1000000010],
}

const listed = new URL("../../data/watermarks.json", import.meta.url).pathname

const watermarks: ReadonlyMap<string, ReadonlySet<number>> = (() => {
	const extra = existsSync(listed) ? (JSON.parse(readFileSync(listed, "utf8")) as Record<string, ReadonlyArray<number>>) : {}
	const tables = new Set([...Object.keys(KNOWN), ...Object.keys(extra)])
	return new Map([...tables].map((table) => [table, new Set([...(KNOWN[table] ?? []), ...(extra[table] ?? [])])]))
})()

/** Whether `row` of `table` is a watermark row. */
export const isWatermark = (table: string, row: Row): boolean => watermarks.get(table)?.has(Number(row["Id"])) === true
