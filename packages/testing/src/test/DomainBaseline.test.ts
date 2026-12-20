// R02: the domain lint as a test, against a baseline file (moved from the core's DomainLint, C15).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DomainLint, DomainMap } from "causalog"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { expectDomainMap, UPDATE_DOMAIN_BASELINE_ENV } from "../DomainBaseline.js"
import { libraryRegistry } from "../libraryRegistry.js"

const libraryBaseline = DomainLint.baselineOf(DomainMap.domainMap(libraryRegistry))

describe("expectDomainMap", () => {
	let dir: string
	let previous: string | undefined
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "domain-lint-"))
		previous = process.env[UPDATE_DOMAIN_BASELINE_ENV]
		delete process.env[UPDATE_DOMAIN_BASELINE_ENV]
	})
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
		if (previous === undefined) delete process.env[UPDATE_DOMAIN_BASELINE_ENV]
		else process.env[UPDATE_DOMAIN_BASELINE_ENV] = previous
	})

	it("fails with every finding against a missing baseline, and writes it when asked", async () => {
		const baselinePath = join(dir, "domains.baseline")
		await expect(expectDomainMap(libraryRegistry, { baselinePath })).rejects.toThrow(
			/2 finding\(s\)[\s\S]*Lending -> Catalog: BookLoaned\.book -> BookAdded/
		)
		process.env[UPDATE_DOMAIN_BASELINE_ENV] = "1"
		await expectDomainMap(libraryRegistry, { baselinePath })
		expect(readFileSync(baselinePath, "utf8")).toBe(libraryBaseline)
		delete process.env[UPDATE_DOMAIN_BASELINE_ENV]
		await expect(expectDomainMap(libraryRegistry, { baselinePath })).resolves.toMatchObject({
			edges: [{ from: "Lending", to: "Catalog", count: 2 }],
		})
	})

	it("still fails on rules after writing the baseline", async () => {
		const baselinePath = join(dir, "domains.baseline")
		writeFileSync(baselinePath, "")
		process.env[UPDATE_DOMAIN_BASELINE_ENV] = "1"
		await expect(
			expectDomainMap(libraryRegistry, { baselinePath, rules: [{ deny: ["Lending", "Catalog"] }] })
		).rejects.toThrow(/Rule \{"deny":\["Lending","Catalog"\]\} forbids/)
	})
})
