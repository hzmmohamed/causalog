/**
 * Compile-time check against the built `dist` through the package's own `exports`: the schemas `Report` and
 * `Lock` re-export from `@causalog/testing/internal` are values and types, as at run time (the declaration bundler
 * wrote them as types only; `scripts/dts-values.ts` restores the values). Run by `scripts/dist-smoke.ts` after
 * `pnpm build`.
 */
import { Schema } from "effect"
import { Lock, Report } from "@causalog/testing/internal"

export const schemas = [Report.Summary, Report.Coverage, Report.SummaryLine, Lock.Entry, Lock.LockFile]

export const decodeSummary = Schema.decodeUnknownSync(Report.Summary)
export const decodeLock = Schema.decodeUnknownSync(Lock.LockFile)

export type Held = {
	readonly summary: Report.Summary
	readonly coverage: Report.Coverage
	readonly line: Report.SummaryLine
	readonly entry: Lock.Entry
	readonly lock: Lock.LockFile
}
