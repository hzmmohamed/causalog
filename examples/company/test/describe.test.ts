// QL07: every company query prints, with `Query.describe`, exactly the Cypher/GQL text that
// `docs/architecture/reducers.md` §7.2 shows for it. The expected text is read from the note, so the note and the
// printer cannot drift apart.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { Model } from "graph-eventstore"
import { describe, expect, it } from "vitest"

import {
	CaseResolution,
	CasesAboutScan,
	CasesByDepot,
	company,
	CurrentAssignment,
	PackageTimeline,
	Scans,
} from "../src/Company.ts"

const { Query } = Model.kit(company)

/** §7.2 of the reducers note: each `**Name**` heading and the `cypher` block under it. */
const printedInTheNote = (): ReadonlyMap<string, string> => {
	const note = readFileSync(
		join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "architecture", "reducers.md"),
		"utf8"
	)
	const section = note.slice(note.indexOf("### 7.2"), note.indexOf("### 7.3"))
	return new Map(
		Array.from(section.matchAll(/\*\*(\w+)\*\*[^\n]*\n\n```cypher\n([\s\S]*?)\n```/g), (m) => [m[1]!, m[2]!])
	)
}

describe("Query.describe on the company queries (QL07)", () => {
	const expected = printedInTheNote()
	const queries = [CurrentAssignment, Scans, PackageTimeline, CasesAboutScan, CasesByDepot, CaseResolution]

	it("the note shows every query", () => {
		expect([...expected.keys()]).toEqual(queries.map((q) => q.name))
	})

	it.each(queries.map((q) => [q.name, q] as const))("%s prints as the note shows", (name, query) => {
		expect(Query.describe(query)).toBe(expected.get(name))
	})
})
