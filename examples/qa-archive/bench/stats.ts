/** The statistics of `packages/causalog/bench/runtime/stats.ts`, copied: the example has its own harness. */

/** The `p` quantile (0..1) of `xs`, by the nearest-rank method. */
export const percentile = (xs: ReadonlyArray<number>, p: number): number => {
	if (xs.length === 0) return Number.NaN
	const sorted = [...xs].sort((a, b) => a - b)
	const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
	return sorted[rank]!
}

export const median = (xs: ReadonlyArray<number>): number => percentile(xs, 0.5)

/** Rounds to three significant digits. */
export const round3 = (x: number): number => (x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(3)))

/** A seeded generator of numbers in [0, 1) (mulberry32), so a sample repeats. */
export const seeded = (seed: number) => {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}
