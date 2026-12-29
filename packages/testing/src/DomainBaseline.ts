/**
 * The domain lint as a test: a registry's domain map checked against its baseline file
 * (`docs/architecture/composable-registries.md` §6). The checks themselves are the core's (`DomainLint`, a plain
 * function a deploy gate also calls); this module reads and writes the file, so it is Node only.
 *
 * @module
 */
import { DomainLint, DomainMap } from "causalog"

import type { Registry } from "causalog"

/** The environment variable that makes {@link expectDomainMap} write the baseline instead of checking it. */
export const UPDATE_DOMAIN_BASELINE_ENV = "GES_UPDATE_DOMAIN_BASELINE"

/**
 * @since 0.1.0
 * @public
 */
export interface ExpectDomainMapOptions extends DomainMap.DomainMapOptions {
	/** The baseline file. A missing file is an empty baseline. */
	readonly baselinePath: string
	readonly rules?: ReadonlyArray<DomainLint.DomainRule>
}

/**
 * A test helper (vitest or any runner that fails on a rejected promise): maps
 * the registry, checks it against the baseline file and the rules, and throws
 * with every finding's message. With `GES_UPDATE_DOMAIN_BASELINE` set (to
 * anything but `""` or `"0"`), it first writes the map's baseline to the file,
 * so only rule findings remain. Node only (it reads and writes the file with
 * `node:fs`, imported when it runs).
 *
 * **Example** (Checking the domain map against its baseline)
 *
 * ```ts
 * import { it } from "vitest"
 * import { expectDomainMap } from "@causalog/testing"
 * import { library } from "./library.js"
 *
 * it("keeps the domain map", async () => {
 *   const map = await expectDomainMap(library, { baselinePath: "src/domains.baseline" })
 *   console.log(map)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const expectDomainMap = async (
	registry: Registry.Any,
	options: ExpectDomainMapOptions
): Promise<DomainMap.DomainMap> => {
	const fs = await import("node:fs/promises")
	const map = DomainMap.domainMap(registry, options)
	const flag = globalThis.process?.env?.[UPDATE_DOMAIN_BASELINE_ENV]
	if (flag !== undefined && flag !== "" && flag !== "0") {
		await fs.writeFile(options.baselinePath, DomainLint.baselineOf(map))
	}
	const baseline = await fs.readFile(options.baselinePath, "utf8").catch((error: unknown) => {
		if ((error as { code?: unknown } | null)?.code === "ENOENT") return ""
		throw error
	})
	const findings = DomainLint.checkDomainMap(map, baseline, options.rules)
	if (findings.length > 0) {
		throw new Error(
			`Domain lint: ${findings.length} finding(s) against ${options.baselinePath}` +
				` (set ${UPDATE_DOMAIN_BASELINE_ENV}=1 to rewrite the baseline)\n\n${DomainLint.formatFindings(findings)}`
		)
	}
	return map
}
