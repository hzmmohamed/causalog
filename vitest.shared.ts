// Every workspace package's `exports` has an `@causalog/source` condition that points at its TypeScript source
// (`src/*.ts`). The vitest configs turn it on, so the tests and examples import every workspace package from
// source and need no `pnpm build` first. Published consumers never set the condition, and the files it names are
// not in the tarballs. The built packages are tested once, at the end, by `pnpm dist-smoke` and `pnpm create-smoke`.

/** The export condition naming each workspace package's source. */
export const sourceCondition = "@causalog/source"

/**
 * Vite's resolution for the tests (the `ssr` environment vitest runs them in): the source condition first, then
 * Vite's defaults for a server.
 */
export const fromSource = {
	ssr: { resolve: { conditions: [sourceCondition, "module", "node", "development|production"] } },
}

/**
 * A property test's number of runs: `full`, or a tenth of it (at least 1) under `CAUSALOG_TEST_BUDGET=fast`, the
 * profile for iterating on a fix. CI and the full run before a push keep the full budgets.
 */
export const testRuns = (full: number): number =>
	process.env["CAUSALOG_TEST_BUDGET"] === "fast" ? Math.max(1, Math.ceil(full / 10)) : full
