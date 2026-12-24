/**
 * #200 (T40): one lease module, one setup gate and no trace module. Over the git-tracked `.ts` files of
 * `packages/causalog/src` outside `src/test`: the old lease, lease session, setup gate and trace modules are gone,
 * and the lease module and its lost-lease error are in `projector/`; the checkpoint imports nothing from the lease
 * module; nothing declares the trace logger's names; and the two old setup version strings appear only in
 * `projector/Setup.ts`, beside exactly one new one. The failure lists each file and line. The same matcher, run on a
 * planted second file, must report it, so the walk cannot pass vacuously.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"

import { describe, expect, it } from "vitest"

const SRC = "packages/projection-postgres/src/"
const SETUP = `${SRC}Setup.ts`
const CHECKPOINT = `${SRC}Checkpoint.ts`
/** The trees walked: the core's sources and the projection packages'. */
const TREES = [
	"packages/causalog/src/",
	"packages/projection/src/",
	SRC,
	"packages/projection-postgraphile/src/",
	"packages/projection-hosting/src/",
]

/** Modules that must be gone, wherever they would be. */
const GONE = ["ProjectorLease.ts", "LeaseSession.ts", "ProjectorSetup.ts", "ProjectorTrace.ts"]
/** Modules that must be there. */
const PRESENT = [`${SRC}Lease.ts`, "packages/projection/src/LeaseLost.ts"]
/** A declaration of one of the trace logger's names. */
const TRACE_NAME =
	/\b(?:const|let|var|function|class|interface|type|enum)\s+(?:makeProjectorTraceLogger|renderMermaidSequenceDiagram|ASYNC_ACTIONS|LANE_LABELS)\b/
/** An import of the lease module (static, re-export or dynamic). */
const LEASE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*)["']\.\/Lease\.js["']/
/** One of the two old setup version strings, as a literal. */
const OLD_VERSION = /["'`](?:projector-setup\/v1|projector-declared-setup\/v2)["'`]/
/** Any setup version string, as a literal. */
const VERSION_LITERAL = /["'`](projector-[a-z-]*setup\/v\d+)["'`]/g
const OLD_VERSIONS = new Set(["projector-setup/v1", "projector-declared-setup/v2"])

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

interface Source {
	readonly path: string
	readonly text: string
}

const linesMatching = (source: Source, pattern: RegExp): Array<string> =>
	source.text
		.split("\n")
		.flatMap((line, i) => (pattern.test(line) ? [`${source.path}:${i + 1}: ${line.trim()}`] : []))

/** Every way `files` (the modules of `src` outside `src/test`) differ from one of each. */
const offences = (files: ReadonlyArray<Source>): Array<string> => {
	const paths = new Set(files.map((f) => f.path))
	const setup = files.find((f) => f.path === SETUP)
	const literals = setup === undefined ? [] : [...new Set(Array.from(setup.text.matchAll(VERSION_LITERAL), (m) => m[1]!))]
	const newVersions = literals.filter((v) => !OLD_VERSIONS.has(v))
	return [
		...files.filter((f) => GONE.includes(basename(f.path))).map((f) => `${f.path}: still exists`),
		...PRESENT.filter((p) => !paths.has(p)).map((p) => `${p}: missing`),
		...files.filter((f) => f.path === CHECKPOINT).flatMap((f) => linesMatching(f, LEASE_IMPORT)),
		...files.flatMap((f) => linesMatching(f, TRACE_NAME)),
		...files.filter((f) => f.path !== SETUP).flatMap((f) => linesMatching(f, OLD_VERSION)),
		...(newVersions.length === 1
			? []
			: [`${SETUP}: ${newVersions.length} setup version literals besides the old two (${newVersions.join(", ")}), not 1`]),
	]
}

const read = (path: string): Source => ({ path, text: readFileSync(join(root, path), "utf8") })

describe("#200: one of each", () => {
	it("#200: one lease module, one setup gate, and no trace module", () => {
		// The matcher reports a planted second file, so an empty result below is not a matcher that matches nothing.
		const planted: ReadonlyArray<Source> = [
			{ path: SETUP, text: 'const V = "projector-setup/v3"\nconst A = "projector-setup/v1"\nconst B = "projector-declared-setup/v2"' },
			...PRESENT.map((path) => ({ path, text: "" })),
			{ path: CHECKPOINT, text: 'import { x } from "./LeaseLost.js"' },
			{ path: `${SRC}Other.ts`, text: 'const x = 1\nconst SETUP_GATE_VERSION = "projector-setup/v1"' },
		]
		expect(offences(planted)).toEqual([
			`${SRC}Other.ts:2: const SETUP_GATE_VERSION = "projector-setup/v1"`,
		])

		const modules = execFileSync("git", ["ls-files", "-z", ...TREES], { cwd: root, encoding: "utf8" })
			.split("\0")
			.filter((path) => path.endsWith(".ts") && !path.includes("/src/test/"))
			.map(read)
		// The walk reaches the runtime and the setup, so an empty result is not an empty walk.
		expect(modules.map((m) => m.path)).toEqual(expect.arrayContaining([`${SRC}Runtime.ts`, SETUP]))

		expect(offences(modules)).toEqual([])
	})
})
