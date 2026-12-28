// Runs the type-cost benchmark: generates every fixture (gen.mjs), first checks that it compiles
// (`tsgo --noEmit`), then checks each scope with `tsgo --extendedDiagnostics --singleThreaded` three times, keeps
// the median, and writes results.json and the generated tables of RESULTS.md (between the `results:begin` and
// `results:end` markers). A fixture that does not compile is not timed: the run names it with its first errors,
// writes nothing, and exits 1 (AE01).
//
//   node bench/types/run.mjs            # everything (about 20 minutes on 20 cores)
//   node bench/types/run.mjs --quick    # one run per case, 100 and 300 events only (a smoke test); several
//                                       # `tsgo` at a time (BENCH_TYPES_JOBS, default one per core)
//   node bench/types/run.mjs --render   # rewrite RESULTS.md's tables from results.json
//   node bench/types/run.mjs --ql06     # only QL06's effect-qb projector, merged into results.json
import { execFile, execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { availableParallelism, cpus, totalmem } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { generate } from "./gen.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, "../..")
const OUT = join(HERE, "out")
const TSGO = join(PKG, "../../node_modules/.bin/tsgo")
const QUICK = process.argv.includes("--quick")
const RUNS = QUICK ? 1 : 3
const SIZES = QUICK ? [[100, 5], [300, 10]] : [[100, 5], [300, 10], [600, 10]]
const STYLES = ["chained", "literal", "classes"]
const FORMS = ["one", "modules"]
// The command and model styles (gen.mjs): today's builder over every definition style; the shapes of
// docs/architecture/api-ergonomics.md over the chained and literal registries.
const CMDS = ["builder", "fluent", "list", "object", "record", "template"]
const CMD_STYLES = ["chained", "literal"]
// QL04 (docs/architecture/query-language.md §2, "The type budget"): today's program plus one query per plain-fact
// command with its fold as a record of the library's reducers (QL03a) or, the control, as today's `f.reduce` (`foldq`),
// over the chained and literal registries; and each command's event as an effect-qb projector table, alone (`qb`)
// or with one upsert each (`qbwrite`), over the literal registry only (the tables import nothing of the registry).
const QL = [["reducers", CMD_STYLES], ["foldq", CMD_STYLES], ["qb", ["literal"]], ["qbwrite", ["literal"]]]
const QL_CMDS = QL.map(([c]) => c)
// `@causalog/source`: QL06's fixtures import the projection packages' sources, which import the workspace packages by
// name; the condition resolves those to their sources too, so an unbuilt tree compiles and the numbers measure source.
const FLAGS = ["--ignoreConfig", "--strict", "--skipLibCheck", "--module", "NodeNext", "--moduleResolution", "NodeNext",
	"--customConditions", "@causalog/source",
	"--target", "ES2022", "--lib", "ES2022,DOM,DOM.Iterable", "--types", "node", "--moduleDetection", "force",
	"--singleThreaded", "--extendedDiagnostics"]

// --quick runs the program twice. The first pass only records the `tsgo` calls it would make (each answering
// "compiles", so every branch a passing run takes is recorded); they then run JOBS at a time, and the second pass,
// the real one, reads their results. A call the first pass did not record (one a failure leads to) runs when it is
// made, as does declaration emit, which writes to one shared directory. In quick mode the compile gate and the one
// timed run of a scope are the same call, so it runs once. The timings of a parallel run are noisier than the full
// run's, which stays one call at a time; --quick's timings are a smoke test either way (CI never fails on them).
const JOBS = QUICK ? Math.max(1, Number(process.env.BENCH_TYPES_JOBS) || Math.min(availableParallelism(), Math.floor(totalmem() / 2 ** 30))) : 1
let recording = false
const planned = new Map()
const done = new Map()
const callKey = (files, extra) => JSON.stringify([extra, files])
const RECORDED = { ok: true, errors: [], check: 0, emit: 0, total: 0, inst: 0, types: 0, mem: 0 }
const tsgo = (files, extra = ["--noEmit"]) => {
	const key = callKey(files, extra)
	if (recording) {
		if (!extra.includes("--declaration")) planned.set(key, [files, extra])
		return RECORDED
	}
	const hit = done.get(key)
	if (hit !== undefined) return hit
	try {
		return parse(execFileSync(TSGO, [...FLAGS, ...extra, ...files], { cwd: PKG, encoding: "utf8", maxBuffer: 1 << 26 }), true)
	} catch (e) {
		return parse(String(e.stdout), false)
	}
}
const prefetch = async (log) => {
	const queue = [...planned.values()]
	let finished = 0
	const worker = async () => {
		for (let call = queue.shift(); call !== undefined; call = queue.shift()) {
			const [files, extra] = call
			const result = await new Promise((resolve) =>
				execFile(TSGO, [...FLAGS, ...extra, ...files], { cwd: PKG, encoding: "utf8", maxBuffer: 1 << 26 }, (error, stdout) =>
					resolve(parse(String(stdout), error === null))))
			done.set(callKey(files, extra), result)
			if (++finished % 50 === 0) log(`${finished}/${planned.size} tsgo calls, ${JOBS} at a time`)
		}
	}
	await Promise.all(Array.from({ length: JOBS }, worker))
}
const parse = (text, ok) => {
	const num = (k) => Number((text.match(new RegExp(`^${k}:\\s+([\\d.]+)`, "m")) ?? [])[1])
	const errors = text.split("\n").filter((l) => l.includes("error TS"))
	return { ok, errors, check: num("Check time"), emit: num("Emit time"), total: num("Total time"),
		inst: num("Instantiations"), types: num("Types"), mem: Math.round(num("Memory used") / 1024) }
}
const code = (e) => e.match(/error (TS\d+)/)?.[1]
// The compile gate: every fixture must compile before it is timed.
const failures = []
const compiles = (name, files) => {
	const r = tsgo(files)
	if (r.ok) return true
	failures.push({ name, errors: r.errors })
	console.error(`  ! ${name} does not compile (${r.errors.length} errors):\n    ${r.errors.slice(0, 5).join("\n    ")}`)
	return false
}
// Fixtures known not to compile, with the error that says why; recorded, not timed. If one compiles, or fails
// with another error, the run says so (and fails, for another error).
const EXPECTED = {
	// The class style in one registry: "type instantiation is excessively deep" at 600 tags (PR10's finding).
	"classes-one-600": "TS2589",
}
const expectedFailure = (name, files) => {
	const r = tsgo(files)
	const codes = [...new Set(r.errors.map(code))]
	if (r.ok && !recording) console.log(`  note: ${name} compiles now: drop it from EXPECTED in run.mjs`)
	else if (codes.some((c) => c !== EXPECTED[name])) compiles(name, files)
	return { ok: r.ok, codes }
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const measure = (files, extra) => {
	const runs = Array.from({ length: RUNS }, () => tsgo(files, extra))
	const r = runs[0]
	if (!r.ok) console.error(`  ! ${files.join(" ")}: ${r.errors.length} errors\n    ${r.errors.slice(0, 3).join("\n    ")}`)
	return { ...r, check: median(runs.map((x) => x.check)), emit: median(runs.map((x) => x.emit)), total: median(runs.map((x) => x.total)), mem: median(runs.map((x) => x.mem)) }
}
const fixture = (style, form, N, D, features = [], cmd = "builder") => {
	const name = `${style}-${form}-${N}${cmd === "builder" ? "" : "-" + cmd}${features.length ? "-" + features.join("+") : ""}`
	const dir = join(OUT, name)
	const info = generate({ style, form, N, D, out: dir, features, cmd })
	const f = (x) => join("bench/types/out", name, x)
	return { name, dir, info, f, last: info.lastDomain }
}

// QL06: the projector family of `packages/projection-postgres/src/test/QbFamily.ts` declared with effect-qb (three tables) and typed
// by `QbTable.Rows`, against a floor importing the same modules and declaring nothing. *make*: the three
// `Table.make` (QL04's "tables alone"); *items*: and their declaration items with the string form's options and an
// index; *rows*: and `Projector.intents<QbTable.Rows<…>>()` with one typed write per table (QL04's "one
// Query.upsert each", in the projector's own terms).
const QL06_IMPORTS = `import { Column, Query, Table } from "effect-qb"
import { Projector } from "../../../../projection-postgres/src/Builder.js"
import { DateTime } from "effect"
import * as QbTable from "../../../../projection-postgres/src/qb/QbTable.js"
`
const QL06_TABLES = `export const things = Table.make("things", {
	id: Column.text().pipe(Column.primaryKey),
	name: Column.text(),
	size: Column.int().pipe(Column.default(Query.literal(0))),
	note: Column.text().pipe(Column.nullable),
	created_at: QbTable.timestamptz(),
	updated_at: QbTable.timestamptz(),
})
export const renames = Table.make("renames", {
	thing_id: Column.text().pipe(Column.primaryKey),
	latest: Column.text(),
	renamed_at: QbTable.timestamptz(),
	rename_event: Column.text(),
})
export const seen = Table.make("seen", { id: Column.text().pipe(Column.primaryKey), thing_id: Column.text() })
`
const QL06_ITEMS = `export const items = [
	QbTable.item(things, { lww: ["name", "size"], touch: "updated_at", indexes: [{ name: "idx_things_note", columns: ["note"] }] }),
	QbTable.item(renames, { lww: [{ group: "rename", at: "renamed_at", event: "rename_event" }] }),
	QbTable.item(seen),
]
`
const QL06_ROWS = `type Rows = QbTable.Rows<typeof things | typeof renames | typeof seen, { things: "name" | "size"; renames: "rename" }>
const I = Projector.intents<Rows>()
const at = { at: DateTime.makeUnsafe(0), event: "e" }
export const writes = [
	I.upsert("things", { id: "a" }, { name: "x" }, at, { group: "name", insert: { created_at: at.at, updated_at: at.at } }),
	I.upsert("renames", { thing_id: "a" }, { latest: "x" }, at, { group: "rename", insert: {} }),
	I.insert("seen", { id: "a" }, { thing_id: "a" }, at),
]
`
const QL06_FLOOR = `export const floor = [Column, Query, Table, Projector, DateTime, QbTable.item]
`
const QL06_COUNT = 3
const ql06 = () => {
	writeFileSync(join(OUT, "ql06-floor.ts"), QL06_IMPORTS + QL06_FLOOR)
	writeFileSync(join(OUT, "ql06-make.ts"), QL06_IMPORTS + QL06_TABLES)
	writeFileSync(join(OUT, "ql06-items.ts"), QL06_IMPORTS + QL06_TABLES + QL06_ITEMS)
	writeFileSync(join(OUT, "ql06-rows.ts"), QL06_IMPORTS + QL06_TABLES + QL06_ITEMS + QL06_ROWS)
	const files = ["ql06-floor.ts", "ql06-make.ts", "ql06-items.ts", "ql06-rows.ts"].map((f) => `bench/types/out/${f}`)
	if (!files.every((f) => compiles(f, [f]))) return undefined
	const [floor, make, items, rows] = files.map((f) => measure([f]))
	return { tables: QL06_COUNT, floor, make, items, rows }
}

const RENDER = process.argv.includes("--render")
const QL06_ONLY = process.argv.includes("--ql06")
const builderRow = (style, form, N) => results.styles.find((r) => r.style === style && r.form === form && r.cmd === "builder" && r.N === N)
let results
if (RENDER) results = JSON.parse(readFileSync(join(HERE, "results.json"), "utf8"))
else if (QL06_ONLY) {
	results = JSON.parse(readFileSync(join(HERE, "results.json"), "utf8"))
	mkdirSync(OUT, { recursive: true })
	results.ql06 = ql06()
	if (failures.length > 0) process.exit(1)
	writeFileSync(join(HERE, "results.json"), JSON.stringify(results, null, "\t") + "\n")
	console.log("wrote results.json (ql06)")
} else {
const QB_VERSION = JSON.parse(readFileSync(join(PKG, "node_modules/effect-qb/package.json"), "utf8")).version
const TSGO_VERSION = execFileSync(TSGO, ["--version"], { encoding: "utf8" }).trim()
const t0 = Date.now()
const log = (s) => recording || console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s}`)
const runAll = () => {
results = { effectQb: QB_VERSION, machine: `${cpus()[0].model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB`, tsgo: TSGO_VERSION, runs: RUNS, styles: [], features: [], emit: [], extras: [], probes: [] }
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

// 0. The floor: a file that only imports the library's entry and effect.
writeFileSync(join(OUT, "floor.ts"), `import { Model, Registry } from "../../../src/index.js"\nexport const r = [Model.make("Floor", { events: Registry.define({}), commands: [], queries: [] }), Model.kit]\n`)
compiles("floor", ["bench/types/out/floor.ts"])
results.floor = measure(["bench/types/out/floor.ts"])
log(`floor ${results.floor.check}s`)

// 0b. QL06: the effect-qb projector family.
results.ql06 = ql06()
if (results.ql06 !== undefined) {
	const per = (m) => Math.round((m.inst - results.ql06.floor.inst) / QL06_COUNT)
	log(`ql06: ${per(results.ql06.make)} inst. a Table.make, ${per(results.ql06.rows)} with its item, rows and one typed write (QL04: about 553 and 1,836)`)
}

// 1. Probes: the prototypes reject what they should (each `@ts-expect-error` must be used) and accept the rest.
for (const style of STYLES)
	for (const form of FORMS) {
		const fx = fixture(style, form, 100, 5, ["probe"])
		const r = tsgo([fx.f("probe.ts")])
		if (!r.ok) compiles(`${fx.name} (probe.ts)`, [fx.f("probe.ts")])
		results.probes.push({ style, form, ok: r.ok, errors: r.errors })
		log(`probe ${style}/${form}: ${r.ok ? "ok" : r.errors.join("; ")}`)
	}

// 2. Styles × forms × sizes: whole program, last domain only, events only (and modules without the merge); then
// the command and model styles over the same registries (whole program and last domain; the events are the same).
for (const [N, D] of SIZES)
	for (const cmd of CMDS)
		for (const style of cmd === "builder" ? STYLES : CMD_STYLES)
			for (const form of FORMS) {
				const fx = fixture(style, form, N, D, [], cmd)
				if (fx.name in EXPECTED) {
					const r = expectedFailure(fx.name, [fx.f("all.ts"), fx.f("consumer.ts")])
					if (!r.ok) {
						results.styles.push({ style, form, cmd, N, D, info: fx.info, failsWith: r.codes })
						log(`${style}/${form}/${cmd}/${N}: does not compile (${r.codes.join(", ")}), as expected`)
						continue
					}
				} else if (!compiles(fx.name, [fx.f("all.ts"), fx.f("consumer.ts")])) continue
				const eventsLast = form === "one" ? "events.ts" : `events${fx.last}.ts`
				const row = { style, form, cmd, N, D, info: fx.info }
				row.whole = measure([fx.f("all.ts"), fx.f("consumer.ts")])
				row.domain = measure([fx.f(`commands${fx.last}.ts`)])
				if (cmd === "builder") {
					row.events = measure([fx.f("events.ts")])
					row.eventsLast = form === "one" ? row.events : measure([fx.f(eventsLast)])
					if (form === "modules") row.modulesOnly = measure([fx.f("modulesonly.ts")])
				}
				results.styles.push(row)
				log(`${style}/${form}/${cmd}/${N}: whole ${row.whole.check}s, domain ${row.domain.check}s`)
			}

// 2b. QL04: reducer records and effect-qb tables, at every size, against the builder row of the same style, form and
// size; the tables alone (every domain's) against a file importing only what they use of effect-qb.
for (const [N, D] of SIZES)
	for (const [cmd, styles] of QL)
		for (const style of styles)
			for (const form of FORMS) {
				const fx = fixture(style, form, N, D, [], cmd)
				const files = [fx.f("all.ts"), fx.f("consumer.ts"), ...(cmd === "reducers" ? [fx.f("rprobe.ts")] : [])]
				if (builderRow(style, form, N) === undefined || !compiles(fx.name, files)) continue
				const row = { style, form, cmd, N, D, info: fx.info }
				row.whole = measure([fx.f("all.ts"), fx.f("consumer.ts")])
				row.domain = measure([fx.f(`commands${fx.last}.ts`)])
				if (cmd.startsWith("qb") && form === "one") {
					row.tables = measure([fx.f("tablesonly.ts")])
					row.qbFloor = measure([fx.f("qbfloor.ts")])
				}
				results.styles.push(row)
				log(`${style}/${form}/${cmd}/${N}: whole ${row.whole.check}s, domain ${row.domain.check}s`)
			}

// 3. Features and API shapes at 300 events: the last domain's command file with and without one use per command.
const FEATURES = ["leaf5", "relation", "pathref", "ghosts", "foldkit", "curried", "kit", "free", "store"]
for (const style of STYLES)
	for (const form of FORMS) {
		const base = builderRow(style, form, 300)
		if (base === undefined) continue
		for (const feature of FEATURES) {
			const fx = fixture(style, form, 300, 10, [feature])
			if (!compiles(fx.name, [fx.f(`commands${fx.last}.ts`), fx.f("feature.ts")])) continue
			const uses = readFileSync(join(fx.dir, "feature.ts"), "utf8").split("\n").filter((l) => l.startsWith("export const")).length
			const m = measure([fx.f(`commands${fx.last}.ts`), fx.f("feature.ts")])
			results.features.push({ style, form, feature, uses, m, base: base.domain, eventsLast: base.eventsLast })
			log(`feature ${style}/${form}/${feature}: ${m.check}s (${uses} uses)`)
		}
		// Revisions (one tag in 50): the registry alone, against the same registry without them. The whole program
		// is expected not to compile (TS2719: no requirement over a query compiles on a registry with a revised
		// payload); it is recorded, not gated, and the note below says when that changes.
		const fx = fixture(style, form, 300, 10, ["rev"])
		const events = measure([fx.f("events.ts")])
		const whole = tsgo([fx.f("all.ts"), fx.f("consumer.ts")])
		if (whole.ok && !recording) console.log(`  note: ${fx.name} compiles: revisions can join the default model again (gen.mjs)`)
		if (events.ok) results.extras.push({ what: "rev", style, form, events, wholeOk: whole.ok, wholeCodes: [...new Set(whole.errors.map(code))], base })
		else compiles(`${fx.name} (events.ts)`, [fx.f("events.ts")])
	}

// 4. Declaration emit at 300 events: one module's events file and the merged registry (one registry: events.ts).
const DTS = join(OUT, "dts")
for (const style of STYLES)
	for (const form of FORMS) {
		const fx = fixture(style, form, 300, 10)
		const targets = form === "one" ? [["registry", "events.ts"]] : [["one module", `events${fx.last}.ts`], ["merged", "events.ts"]]
		// The class style's registry type points at its classes: their declarations are the comparable size.
		if (style === "classes") targets.push(form === "one" ? ["classes", "classes.ts"] : ["one module's classes", `classes${fx.last}.ts`])
		for (const [what, file] of targets) {
			rmSync(DTS, { recursive: true, force: true })
			const m = measure([fx.f(file)], ["--declaration", "--emitDeclarationOnly", "--outDir", DTS])
			let bytes = 0
			try {
				bytes = statSync(join(DTS, "bench/types/out", fx.name, file.replace(/\.ts$/, ".d.ts"))).size
			} catch {
				bytes = NaN
			}
			results.emit.push({ style, form, what, m, bytes })
			log(`emit ${style}/${form}/${what}: ${m.emit}s, ${bytes} bytes`)
		}
	}

// 5. A domain graph with cycles, resolved by seam modules; the parametrised module of §3.3.
for (const style of STYLES)
	for (const form of FORMS) {
		const base = builderRow(style, form, 300)
		const fx = fixture(style, form, 300, 10, ["seam"])
		if (base === undefined || !compiles(fx.name, [fx.f("all.ts"), fx.f("consumer.ts")])) continue
		results.extras.push({ what: "seam", style, form, whole: measure([fx.f("all.ts"), fx.f("consumer.ts")]), events: measure([fx.f("events.ts")]), base })
		log(`seam ${style}/${form}`)
	}
{
	const base = builderRow("chained", "modules", 300)
	const fx = fixture("chained", "modules", 300, 10, ["param"])
	// `sketch.ts` (the §3.3 sketch) is expected not to compile; `comments.ts` and the rest must.
	if (base !== undefined && compiles(fx.name, [fx.f("all.ts"), fx.f("consumer.ts"), fx.f("comments.ts")]))
		results.extras.push({ what: "param", style: "chained", form: "modules", whole: measure([fx.f("all.ts"), fx.f("consumer.ts")]), events: measure([fx.f("events.ts")]), comments: measure([fx.f("comments.ts")]), sketch: tsgo([fx.f("sketch.ts")]), base })
	log("param")
}
rmSync(DTS, { recursive: true, force: true })
}
if (JOBS > 1) {
	recording = true
	runAll()
	recording = false
	console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${planned.size} tsgo calls planned, ${JOBS} at a time`)
	await prefetch(log)
}
runAll()
if (failures.length > 0) {
	writeFileSync(join(OUT, "results.partial.json"), JSON.stringify(results, null, "\t") + "\n")
	console.error(`\n${failures.length} fixture${failures.length > 1 ? "s do" : " does"} not compile; nothing written (partial results: bench/types/out/results.partial.json):`)
	for (const f of failures) console.error(`  ${f.name}\n    ${f.errors.slice(0, 3).join("\n    ")}`)
	process.exit(1)
}
writeFileSync(join(HERE, "results.json"), JSON.stringify(results, null, "\t") + "\n")
log("wrote results.json")

}
// ---- RESULTS.md tables ---------------------------------------------------------------------------------
const s = (x) => (Number.isFinite(x) ? x.toFixed(2) : "—")
const k = (x) => (Number.isFinite(x) ? Math.round(x / 1000).toLocaleString("en-US") + "k" : "—")
const ratio = (a, b) => (b > 0 ? (a / b).toFixed(2) + "×" : "—")
const md = []
const RUNS_ = results.runs
const flag = (m) => (m.ok ? "" : ` (**${m.errors.map((e) => e.match(/error (TS\d+)/)?.[1]).join(", ")}**)`)
md.push(`Machine: ${results.machine}. \`tsgo\` ${results.tsgo}. Median of ${RUNS_} single-threaded run${RUNS_ > 1 ? "s" : ""}. Every fixture timed compiles (the run fails otherwise). Floor (a file importing only the library's entry and \`effect\`): ${s(results.floor.check)} s check, ${k(results.floor.inst)} instantiations, ${results.floor.mem} MB.`, "")
if (results.ql06 !== undefined) {
	const q = results.ql06
	const per = (m) => Math.round((m.inst - q.floor.inst) / q.tables)
	md.push("### QL06: the effect-qb projector family", "", `The family of \`packages/projection-postgres/src/test/QbFamily.ts\` (${q.tables} tables) declared with effect-qb, against a file importing the same modules and declaring nothing (${s(q.floor.check)} s, ${k(q.floor.inst)}). *Per table* is the instantiations over that floor over the tables (the check times are within the floor's noise). QL04 measured about 553 instantiations a \`Table.make\` and 1,836 with one \`Query.upsert\`, against 3,500–3,800 a command.`, "")
	md.push("| What | Check (s) | Inst. | Per table (inst.) | Within QL04's figure |", "|---|---:|---:|---|---|")
	md.push(`| \`Table.make\` | ${s(q.make.check)} | ${k(q.make.inst)} | ${per(q.make).toLocaleString("en-US")} | ${per(q.make) <= 680 ? "yes" : "**no**"} (QL04: 553–680) |`)
	md.push(`| + \`QbTable.item\` with options and an index | ${s(q.items.check)} | ${k(q.items.inst)} | ${per(q.items).toLocaleString("en-US")} | — |`)
	md.push(`| + \`QbTable.Rows\`, typed intents, one write each (the declared projector) | ${s(q.rows.check)} | ${k(q.rows.inst)} | ${per(q.rows).toLocaleString("en-US")} | ${per(q.rows) <= 2030 ? "yes" : "**no**"} (QL04: 1,836–2,030 with one \`Query.upsert\`) |`, "")
}
md.push("### Probes", "", "| Style | Form | Expected errors raised, nothing else |", "|---|---|---|")
for (const p of results.probes) md.push(`| ${p.style} | ${p.form} | ${p.ok ? "yes" : "**no**: " + p.errors.slice(0, 2).join("; ").replace(/\|/g, "\\|")} |`)
const builder = results.styles.filter((r) => r.cmd === "builder")
md.push("", "### Styles and forms", "", "Today's commands (the builder). Check time in seconds; instantiations in thousands; memory in MB. *Whole* is every domain's command file (its queries, requirements, commands and model) plus one filter on the merged registry; *domain* is the last domain's command file and what it imports; *events* is the registry alone (for modules, with the merge).", "")
md.push("| Style | Form | Events | Whole (s) | Whole inst. | Whole MB | Domain (s) | Domain inst. | Domain MB | Events (s) | Events inst. |", "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
for (const r of builder)
	md.push(r.failsWith !== undefined ? `| ${r.style} | ${r.form} | ${r.N} | does not compile (${r.failsWith.join(", ")}) | — | — | — | — | — | — | — |` : `| ${r.style} | ${r.form} | ${r.N} | ${s(r.whole.check)}${flag(r.whole)} | ${k(r.whole.inst)} | ${r.whole.mem} | ${s(r.domain.check)}${flag(r.domain)} | ${k(r.domain.inst)} | ${r.domain.mem} | ${s(r.events.check)}${flag(r.events)} | ${k(r.events.inst)} |`)
md.push("", "The merge step alone (modules): events with the merge against every module without it.", "", "| Style | Events | Modules only (s) | With merge (s) | Merge (s) | Merge inst. |", "|---|---:|---:|---:|---:|---:|")
for (const r of builder.filter((x) => x.form === "modules" && x.failsWith === undefined)) md.push(`| ${r.style} | ${r.N} | ${s(r.modulesOnly.check)} | ${s(r.events.check)} | ${s(r.events.check - r.modulesOnly.check)} | ${k(r.events.inst - r.modulesOnly.inst)} |`)
md.push("", "### Command and model styles", "", "The same registries and the same commands, queries and requirements, written in the shapes of `docs/architecture/api-ergonomics.md` (all the library's: the object form of `Command.make` since PR105, `Command.record` since PR107, the model from lists since PR108): *fluent*, today's commands with the filters as `Filter.tag(…).tracesTo(id, { via })` (the library's since PR103, so the same program as *builder*); *list*, today's commands with the model built from lists; *object*, every command as `Command.make(name, { … })` with the fluent filter and the list-built model; *record*, as *object* with each plain fact as `Command.record(tag, { offline })`; *template*, as *object* with each query's sources written over `p`, `(p) => …`, the template detected (QL05; one form since #503). Against the builder row of the same style, form and size.", "")
md.push("| Style | Form | Events | Commands | Whole (s) | Whole inst. | Whole MB | Domain (s) | Domain inst. | Against the builder, whole (time, inst.) |", "|---|---|---:|---|---:|---:|---:|---:|---:|---|")
for (const r of results.styles.filter((x) => CMD_STYLES.includes(x.style) && !QL_CMDS.includes(x.cmd)).sort((a, b) => a.N - b.N || CMD_STYLES.indexOf(a.style) - CMD_STYLES.indexOf(b.style) || FORMS.indexOf(a.form) - FORMS.indexOf(b.form) || CMDS.indexOf(a.cmd) - CMDS.indexOf(b.cmd))) {
	const b = builderRow(r.style, r.form, r.N)
	md.push(`| ${r.style} | ${r.form} | ${r.N} | ${r.cmd} | ${s(r.whole.check)} | ${k(r.whole.inst)} | ${r.whole.mem} | ${s(r.domain.check)} | ${k(r.domain.inst)} | ${r.cmd === "builder" ? "—" : `${ratio(r.whole.check, b.whole.check)}, ${ratio(r.whole.inst, b.whole.inst)}`} |`)
}
{
	// QL04: per added query or table, against a command (the builder row's whole program less its registry, over its
	// commands). The study's rule: a reducer record costing more than a command's worth of instantiations per query fails.
	const ql = results.styles.filter((x) => QL_CMDS.includes(x.cmd))
	const ms = (x) => (Number.isFinite(x) ? (x * 1000).toFixed(1) : "—")
	md.push("", "### QL04: reducer records and effect-qb tables", "", `Today's program (the builder) plus, for *reducers*, one query per plain-fact command whose fold is a record of reducers (\`reducers.ts\`, QL04's stand-in, deleted by QL03a: \`groupBy\` a backlink path of \`{ latest(…).exclude(revoker, backlink), count, set }\`, or a record with \`exists\` where the tag has no single-tag backlink), and for *foldq*, the control, the same queries with today's \`f.reduce\`; for *qb*, each command's event as an effect-qb ${results.effectQb ?? ""} \`Table.make\` projector table (id, stamp, a column per backlink and payload field), and for *qbwrite*, the same with one \`Query.upsert\` per table. *Added*: the queries or tables. *Per added*: the whole program's cost over the builder's, over the added; *per command*: the builder's whole program less its registry, over its commands. *Fits*: per added under a command's instantiations (query-language.md §2).`, "")
	md.push("| Style | Form | Events | What | Added | Whole (s) | Whole inst. | Over the builder (s, inst.) | Per added (ms, inst.) | Per command (ms, inst.) | Per added / per command (inst.) | Fits |", "|---|---|---:|---|---:|---:|---:|---|---|---|---:|---|")
	for (const r of [...ql].sort((a, b) => a.N - b.N || QL_CMDS.indexOf(a.cmd) - QL_CMDS.indexOf(b.cmd) || CMD_STYLES.indexOf(a.style) - CMD_STYLES.indexOf(b.style) || FORMS.indexOf(a.form) - FORMS.indexOf(b.form))) {
		const b = builderRow(r.style, r.form, r.N)
		const added = r.info.groupQueries || r.info.tables
		const dt = r.whole.check - b.whole.check
		const di = r.whole.inst - b.whole.inst
		const ct = (b.whole.check - b.events.check) / b.info.commands
		const ci = (b.whole.inst - b.events.inst) / b.info.commands
		md.push(`| ${r.style} | ${r.form} | ${r.N} | ${r.cmd} | ${added} | ${s(r.whole.check)} | ${k(r.whole.inst)} | ${dt < 0 ? "" : "+"}${s(dt)}, ${di < 0 ? "" : "+"}${k(di)} | ${ms(dt / added)}, ${Math.round(di / added).toLocaleString("en-US")} | ${ms(ct)}, ${Math.round(ci).toLocaleString("en-US")} | ${(di / added / ci).toFixed(2)} | ${di / added < ci ? "yes" : "**no**"} |`)
	}
	const alone = ql.filter((r) => r.tables !== undefined)
	if (alone.length > 0) {
		md.push("", "The tables alone (every domain's tables file, no registry), against a file importing only `Column`, `Query` and `Table` from effect-qb:", "", "| What | Events | Tables | Check (s) | Inst. | effect-qb floor (s, inst.) | Per table (ms, inst.) |", "|---|---:|---:|---:|---:|---|---|")
		for (const r of alone.sort((a, b) => QL_CMDS.indexOf(a.cmd) - QL_CMDS.indexOf(b.cmd) || a.N - b.N))
			md.push(`| ${r.cmd} | ${r.N} | ${r.info.tables} | ${s(r.tables.check)} | ${k(r.tables.inst)} | ${s(r.qbFloor.check)}, ${k(r.qbFloor.inst)} | ${ms((r.tables.check - r.qbFloor.check) / r.info.tables)}, ${Math.round((r.tables.inst - r.qbFloor.inst) / r.info.tables).toLocaleString("en-US")} |`)
	}
}
md.push("", "### Features and API shapes (300 events, last domain)", "", "One use per command of the last domain, in a file typed like its commands. *Cost* is what the command file adds over its events (check time and instantiations); the budget is under 2× the baseline per command file: the command file with the feature costs under twice the command file without it (ratio below 2.00×, judged on instantiations, which do not vary between runs).", "")
md.push("| Style | Form | Feature | Uses | Check (s) | Inst. | Cost ratio, time | Cost ratio, inst. | Within budget |", "|---|---|---|---:|---:|---:|---:|---:|---|")
for (const f of results.features) {
	const ct = (f.m.check - f.eventsLast.check) / (f.base.check - f.eventsLast.check)
	const ci = (f.m.inst - f.eventsLast.inst) / (f.base.inst - f.eventsLast.inst)
	md.push(`| ${f.style} | ${f.form} | ${f.feature} | ${f.uses} | ${s(f.m.check)} | ${k(f.m.inst)} | ${ct.toFixed(2)}× | ${ci.toFixed(2)}× | ${f.m.ok ? (ci < 2 ? "yes" : "**no**") : "**does not compile**"} |`)
}
md.push("", "Baselines (the command file alone): " + builder.filter((r) => r.N === 300).map((r) => `${r.style}/${r.form} ${s(r.domain.check)} s, ${k(r.domain.inst)}`).join("; ") + ".", "")
md.push("### Revisions, cycles, the parametrised module", "", "*rev*: one tag in 50 with a payload revision, the registry alone against the same registry without them; its whole program does not compile today (TS2719, or TS2322 in the class style: on a registry with a revised payload no requirement over a query compiles), so it is not timed. *seam* and *param*: the whole program against the 300-event baseline.", "", "| What | Style | Form | Check (s) | Inst. | Against the 300-event baseline |", "|---|---|---|---:|---:|---|")
for (const x of results.extras.filter((e) => e.what === "rev")) md.push(`| rev (registry) | ${x.style} | ${x.form} | ${s(x.events.check)} | ${k(x.events.inst)} | ${ratio(x.events.check, x.base.events.check)} time, ${ratio(x.events.inst, x.base.events.inst)} inst.; whole program ${x.wholeOk ? "**compiles**" : `does not compile (${x.wholeCodes.join(", ")})`} |`)
for (const x of results.extras.filter((e) => e.what !== "rev")) md.push(`| ${x.what} | ${x.style} | ${x.form} | ${s(x.whole.check)} | ${k(x.whole.inst)} | ${ratio(x.whole.check, x.base.whole.check)} time, ${ratio(x.whole.inst, x.base.whole.inst)} inst.${x.whole.ok ? "" : "; **errors**: " + x.whole.errors.slice(0, 1).join("").replace(/\|/g, "\\|")}${x.comments ? `; \`comments.ts\` (fallback) alone ${s(x.comments.check)} s, ${x.comments.ok ? "compiles" : "**errors**"}; the §3.3 sketch: ${x.sketch.ok ? "compiles" : x.sketch.errors.map((e) => e.match(/error (TS\d+)/)?.[1]).join(", ")}` : ""} |`)
md.push("", "### Declaration emit (300 events)", "", "| Style | Form | File | Emit (s) | `.d.ts` size (KB) |", "|---|---|---|---:|---:|")
for (const e of results.emit) md.push(`| ${e.style} | ${e.form} | ${e.what} | ${s(e.m.emit)} | ${Number.isFinite(e.bytes) ? Math.round(e.bytes / 1024) : "—"}${e.m.ok ? "" : " (errors)"} |`)
const RES = join(HERE, "RESULTS.md")
const doc = readFileSync(RES, "utf8")
const [head, rest] = doc.split("<!-- results:begin -->")
const tail = rest.split("<!-- results:end -->")[1]
writeFileSync(RES, `${head}<!-- results:begin -->\n${md.join("\n")}\n<!-- results:end -->${tail}`)
console.log("wrote RESULTS.md")
