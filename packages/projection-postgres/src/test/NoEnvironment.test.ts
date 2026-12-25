/**
 * #199 (T39): the projector takes its options as values, never from the environment. The git-tracked modules of
 * `src/projector/` (outside `testing.ts`, the SQL harness) read no `process.env` and name none of the environment
 * variables they used to read, and none declares the `projector_lag` gauge. The
 * failure lists each file and line. The same matcher, run on planted lines, must report them, so the walk cannot
 * pass vacuously.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const ENV_READ = /process\.env/
const ENV_NAMES =
	/\b(PROJECTOR_BATCH_SIZE|FEED_WINDOW_EVENTS|FEED_WINDOW_BYTES|FEED_BYTES_FACTOR|FEED_EVENT_OVERHEAD_BYTES|FEED_CATCHUP_CONCURRENCY|FEED_CATCHUP_RESERVED|FEED_CONSUMER_SETTINGS|BATCH_CONCURRENCY|FETCH_CONCURRENCY)\b/
/** A gauge declared under the name `projector_lag`, its name on the call's line or the next. */
const LAG_GAUGE = /Metric\.gauge\(\s*["'`]projector_lag["'`]/g

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

interface Source {
	readonly path: string
	readonly text: string
}

/** Each line of `files` that reads the environment or names one of its variables, as `path:line: text`. */
const environmentOffences = (files: ReadonlyArray<Source>): Array<string> =>
	files.flatMap(({ path, text }) =>
		text
			.split("\n")
			.flatMap((line, i) =>
				ENV_READ.test(line) || ENV_NAMES.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []
			)
	)

/** Each `projector_lag` gauge declared in `files`, as `path:line: text`. */
const lagGauges = (files: ReadonlyArray<Source>): Array<string> =>
	files.flatMap(({ path, text }) =>
		Array.from(text.matchAll(LAG_GAUGE), (match) => {
			const line = text.slice(0, match.index).split("\n").length
			return `${path}:${line}: ${text.split("\n")[line - 1]!.trim()}`
		})
	)

/** The projection packages' sources (their tests excluded below). */
const PROJECTION_SOURCES = [
	"packages/projection/src/",
	"packages/projection-postgres/src/",
	"packages/projection-postgraphile/src/",
	"packages/projection-hosting/src/",
]

const read = (path: string): Source => ({ path, text: readFileSync(join(root, path), "utf8") })

describe("#199: the projector reads no environment", () => {
	it("#199: no projector module reads the environment or names a variable", () => {
		// The matcher reports planted lines, so an empty result below is not a matcher that matches nothing.
		const planted = [{ path: "planted.ts", text: 'const a = process.env["X"]\nconst b = 1\nconst c = FEED_WINDOW_BYTES' }]
		expect(environmentOffences(planted)).toEqual([
			'planted.ts:1: const a = process.env["X"]',
			"planted.ts:3: const c = FEED_WINDOW_BYTES",
		])
		expect(lagGauges([{ path: "planted.ts", text: 'x\nMetric.gauge(\n\t"projector_lag", {})' }])).toEqual([
			"planted.ts:2: Metric.gauge(",
		])

		const modules = execFileSync("git", ["ls-files", "-z", ...PROJECTION_SOURCES], {
			cwd: root,
			encoding: "utf8",
		})
			.split("\0")
			.filter(
				(path) =>
					path.endsWith(".ts") && !path.includes("/src/test/") && path !== "packages/projection-postgres/src/testing.ts"
			)
			.map(read)
		// The walk reaches the runtime and the feed, so an empty result is not an empty walk.
		expect(modules.map((m) => m.path)).toEqual(
			expect.arrayContaining(["packages/projection-postgres/src/Runtime.ts", "packages/projection-postgres/src/Feed.ts"])
		)

		expect([
			...environmentOffences(modules),
			...lagGauges(modules),
		]).toEqual([])
	})
})
