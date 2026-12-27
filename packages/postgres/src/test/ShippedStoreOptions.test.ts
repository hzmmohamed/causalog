// The store options and schema functions #504 (G6c) removes are gone from everything that ships: the packages'
// sources and READMEs, the template's stores, the examples and the guide. A caller moves in the same change.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "@effect/vitest"

/** The repository's root, four levels above this file. */
const root = fileURLToPath(new URL("../../../../", import.meta.url))

/** The old store options, schema functions and layer names, each as code or prose would spell it. */
const oldForms: ReadonlyArray<RegExp> = [
	/\btrackPending\b/,
	/\bmigrate: (?:true|false)\b/,
	/\blive: false\b/,
	/\bbackfillBacklinkMigrations\b/,
	/\bapplyStoreSchema\b/,
	/\breadStoreSchema\b/,
	/\bpostgresStoreSchema\b/,
	/\bPostgresStoreSchema/,
	/\bAppliedStoreSchema\b/,
	/\bStoredStoreSchema\b/,
	/\bListenableKeyValueStore\.memory\b/,
	/\bwithStoreCallLabel\b/,
	/\.(?:readerLayer|writerLayer)\b/,
]

/** Whether a line names an old form. */
const flagged = (line: string): boolean => oldForms.some((form) => form.test(line))

/** The files the check reads: what ships, without tests and the generated reference. */
const isShipped = (path: string): boolean => {
	if (path === "packages/testing/src/conformance/store.ts") return false // the suite's own `live` option (G6d)
	if (/^packages\/[^/]+\/src\//.test(path)) return !/\/test\/|\.test\.ts$|\.test\.types\.ts$/.test(path)
	if (/^packages\/[^/]+\/README\.md$/.test(path)) return true
	if (path.startsWith("packages/create-causalog/stores/")) return true
	if (path.startsWith("examples/")) return true
	return path.startsWith("docs-site/") && !path.startsWith("docs-site/reference/")
}

describe("the store options in what ships (#504)", () => {
	it.fails("#504: no shipped source, template, example or guide names the old store options or schema functions", () => {
		for (const line of [
			"Postgres.layer(registry, { tableName, trackPending: true })",
			"Postgres.layer(registry, { migrate: false })",
			"const options = { tableName, live: false }",
			"backfillBacklinkMigrations: false,",
			"yield* applyStoreSchema(options)",
			"import { postgresStoreSchema } from \"@causalog/postgres\"",
			"type Schema = PostgresStoreSchema",
			"Kv.layer(registry, { store: ListenableKeyValueStore.memory() })",
			"events.count(parts).pipe(withStoreCallLabel(\"x\"))",
			"const reader = Postgres.readerLayer(registry)",
		]) {
			expect([line, flagged(line)]).toEqual([line, true])
		}
		for (const line of [
			"yield* Postgres.migrate(options)",
			"Postgres.layer(registry, { tableName, layout: \"check\" })",
			"Postgres.options({ tableName, syncQueue: true })",
			"Kv.layer(registry, { backing: Kv.Backing.memory() })",
			"events.count(parts).pipe(Kv.Metrics.withLabel(\"x\"))",
		]) {
			expect([line, flagged(line)]).toEqual([line, false])
		}

		const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(isShipped)
		expect(files.length).toBeGreaterThan(100)
		const hits = files.flatMap((path) =>
			readFileSync(join(root, path), "utf8")
				.split("\n")
				.flatMap((line, i) => (flagged(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
		)
		expect(hits).toEqual([])
	})
})
