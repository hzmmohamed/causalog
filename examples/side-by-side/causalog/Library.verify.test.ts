/**
 * causalog's side, run: `Verify.model` over the model, with its report kept as a snapshot, and the
 * docs page (`docs-site/side-by-side.md`) checked to quote that report as the run prints it.
 */
import { readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { Verify } from "@causalog/testing"

import { Library, footprintSetup, setup } from "./Library.ts"

// #region verify
it.effect(
	"the library keeps its rules",
	() =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, {
				setup,
				footprintSetup,
				seed: 1,
				search: { depth: 3, staleness: 1 },
				replicas: { count: 3, schedules: 4, steps: 8 },
				walks: { count: 8, length: 5 },
				orders: { histories: 6, maxEvents: 7 },
				storeLaws: { histories: 6, maxEvents: 8 },
			})
			expect(result.report.passed).toBe(true)
			expect(result.text).toMatchSnapshot()
			// The docs page quotes this report: keep it in step.
			const page = readFileSync(new URL("../../../docs-site/side-by-side.md", import.meta.url), "utf8")
			expect(page).toContain("```text\n" + result.text + "\n```")
		}),
	120_000
)
// #endregion verify
