/** The report of one store's benchmark: `results/stage-<n>/<store>.json`, and its section of the stage's README. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ImportReport } from "../src/import/Import.ts"
import type { CacheOutcome } from "../src/Spans.ts"
import type { Kind } from "./cases.ts"
import { median, round3 } from "./stats.ts"

export type Mode = "cold" | "warm" | "cached"

/** One case in one mode. Times are milliseconds; `null` when the query didn't answer. */
export interface Row {
	readonly label: string
	readonly query: string
	readonly kind: Kind
	readonly mode: Mode
	readonly runs: number
	readonly p50: number | null
	readonly p99: number | null
	/** `ok`, or the tag of what the query failed with (`QueryBoundExceeded`). */
	readonly outcome: string
	/** The fold cache's outcome on the timed runs (cached mode). */
	readonly cache?: CacheOutcome
	/** The events the answer shows (posts in a thread, questions in a list, posts counted). */
	readonly events?: number
}

export interface Header {
	readonly stage: number
	readonly store: string
	/** SQLite and memory are filled fresh to the stage's cutoff; Postgres is the store that evolves. */
	readonly fresh: boolean
	readonly site: string
	readonly cutoff: string
	readonly commit: string
	readonly machine: { readonly os: string; readonly cpus: string; readonly node: string; readonly postgres?: string }
	readonly import?: ImportReport
	readonly at: string
}

export interface Report {
	readonly header: Header
	readonly cases: ReadonlyArray<{ readonly label: string; readonly kind: Kind }>
	readonly rows: ReadonlyArray<Row>
}

const KINDS: ReadonlyArray<Kind> = ["lineage", "tag", "tag + payload", "fold"]
const ms = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${round3(x)} ms`)

/** Each kind's warm p50, the median over its cases. */
export const headline = (report: Report): Record<Kind, number | null> =>
	Object.fromEntries(
		KINDS.map((kind) => {
			const p50s = report.rows.filter((r) => r.kind === kind && r.mode === "warm" && r.p50 !== null).map((r) => r.p50!)
			return [kind, p50s.length === 0 ? null : round3(median(p50s))]
		})
	) as Record<Kind, number | null>

/** The store's section of the stage's README. */
export const section = (report: Report): string => {
	const h = report.header
	const lines = [
		`<!-- store:${h.store} -->`,
		`## ${h.store}${h.fresh ? " (filled fresh)" : ""}`,
		"",
		`Site ${h.site}, up to ${h.cutoff}; commit \`${h.commit.slice(0, 10)}\`; ${h.machine.os}, ${h.machine.cpus}, Node ${h.machine.node}${h.machine.postgres === undefined ? "" : `, ${h.machine.postgres}`}.`,
		...(h.import === undefined
			? []
			: [
					"",
					`Import: ${Object.entries(h.import.appended).map(([tag, n]) => `${n} ${tag}`).join(", ") || "nothing new"} in ${round3(h.import.seconds)} s (${Math.round(h.import.eventsPerSecond)} events/s through the commands)${Object.keys(h.import.skipped).length === 0 ? "" : `; skipped ${Object.entries(h.import.skipped).map(([k, n]) => `${n} ${k}`).join(", ")}`}.`,
				]),
		"",
		`Headline, warm p50 (median over the cases): ${KINDS.map((k) => `${k} ${ms(headline(report)[k])}`).join(" · ")}.`,
		"",
		"| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |",
		"|---|---|---|---|---|---|---|---|",
		...report.cases.map((c) => {
			const of = (mode: Mode) => report.rows.find((r) => r.label === c.label && r.mode === mode)
			const [cold, warm, cached] = [of("cold"), of("warm"), of("cached")]
			if (warm?.outcome !== "ok") return `| ${c.label} | ${c.kind} | ${warm?.outcome ?? "—"} | | | | | |`
			return `| ${c.label} | ${c.kind} | ${ms(cold?.p50)} | ${ms(warm.p50)} | ${ms(warm.p99)} | ${ms(cached?.p50)} | ${cached?.cache ?? "—"} | ${warm.events ?? "—"} |`
		}),
		`<!-- /store:${h.store} -->`,
	]
	return lines.join("\n")
}

/** Writes `<store>.json` into `out`, and puts the store's section into `out/README.md`, replacing an older one. */
export const write = (out: string, report: Report): void => {
	mkdirSync(out, { recursive: true })
	writeFileSync(join(out, `${report.header.store}.json`), `${JSON.stringify(report, null, 2)}\n`)
	const readme = join(out, "README.md")
	const title = `# Stage ${report.header.stage}: benchmarks\n\nWritten by \`node bench/run.ts\`; times are milliseconds. Cold is the first run on a new store layer, warm the p50 and p99 of the runs after it, cached the runs after one priming run with \`Queries.FoldCache.layerMemory()\` provided. A tag's feed in stage 1 reads every question and tests the tag in process: the SQL stores can't test a substring, and stage 2 makes tags a list.\n`
	const old = existsSync(readme) ? readFileSync(readme, "utf8") : title
	const store = report.header.store
	const pattern = new RegExp(`<!-- store:${store} -->[\\s\\S]*?<!-- /store:${store} -->`)
	const next = pattern.test(old) ? old.replace(pattern, section(report)) : `${old.trimEnd()}\n\n${section(report)}\n`
	writeFileSync(readme, next.endsWith("\n") ? next : `${next}\n`)
}
