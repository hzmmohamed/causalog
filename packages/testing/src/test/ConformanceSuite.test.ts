/**
 * #505 (TE-8, V-4): `Conformance.suite` takes one options object, and a known gap is chosen by its case's title.
 * The suite registers vitest cases, which a test cannot do from inside itself; so this file replaces
 * `@effect/vitest`, which the suite registers through, with a recorder of each case's title and the variant it is
 * registered through, and its own test is written with vitest's `it`.
 */
import { Memory } from "causalog/memory"
import { expect, it, vi } from "vitest"

import * as Store from "../store.js"

import type { Registry } from "causalog"

/** Each case the suite registered: its title, and the variant (`it.effect`, `it.effect.fails`, …). */
const recorded = vi.hoisted(() => [] as Array<{ readonly title: string; readonly variant: string }>)
/**
 * The mock's `describe` collects as vitest does: a body registered inside another runs after that one returns,
 * in order, and a skipped body runs too, its cases recorded as skipped. `children` is the running body's list of
 * bodies still to run (absent at the top level); `skipping`, whether the running body is skipped.
 */
const collecting = vi.hoisted(() => ({ skipping: false, children: undefined as Array<() => void> | undefined }))

vi.mock("@effect/vitest", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@effect/vitest")>()
	const tester = (variant: string): unknown =>
		new Proxy((title: string) => void recorded.push({ title, variant: collecting.skipping ? `${variant}.skip` : variant }), {
			get: (_, key) =>
				key === "skipIf" || key === "runIf"
					? (condition: unknown) => tester(`${variant}.${key}(${Boolean(condition)})`)
					: tester(`${variant}.${String(key)}`),
		})
	const collect = (body: () => void, skipped: boolean) => {
		const skipping = collecting.skipping || skipped
		const run = () => {
			const before = { ...collecting }
			const children: Array<() => void> = []
			Object.assign(collecting, { skipping, children })
			try {
				body()
			} finally {
				Object.assign(collecting, before)
			}
			for (const child of children) child()
		}
		if (collecting.children === undefined) run()
		else collecting.children.push(run)
	}
	const run = (_title: string, body: () => void) => collect(body, false)
	const skip = (_title: string, body: () => void) => collect(body, true)
	const describe = Object.assign(run, {
		skip,
		skipIf: (condition: unknown) => (condition ? skip : run),
		runIf: (condition: unknown) => (condition ? run : skip),
	})
	return { ...actual, describe, it: tester("it") }
})

/** How a case was registered: through a `.fails` variant, skipped, or plain. */
const kindOf = (variant: string): "fails" | "skipped" | "plain" =>
	/\.fails\b/.test(variant)
		? "fails"
		: /\.skip\b|\.skipIf\(true\)|\.runIf\(false\)/.test(variant)
			? "skipped"
			: "plain"

/** The memory store's views, as its conformance file wires them. */
const views = (registry: Registry.Any) => Memory.layer(registry)

const decodeGap = "a stored row whose payload does not decode is reported to a caller that asks, and skipped (B20)"
const rolePathGap = "context reads with role paths each get their own events (DR-06)"
const newerGap = "a stored row of a newer payload revision is reported as NEWER_REVISION, and skipped (B20)"

it("#505: Conformance.suite runs a known gap's case as failing, chosen by its title", () => {
	/** The cases `Conformance.suite` registers on the memory store with `knownGaps`, by title. */
	const registered = (knownGaps: ReadonlyArray<{ readonly case: string; readonly because: string }>) => {
		recorded.length = 0
		Store.Conformance.suite({ name: "memory", layer: Memory.layer, capabilities: Store.Conformance.everyCapability, views, knownGaps })
		return new Map(recorded.map(({ title, variant }) => [title, kindOf(variant)]))
	}
	const failing = (cases: ReadonlyMap<string, string>) => [...cases].filter(([, kind]) => kind === "fails").map(([title]) => title)

	const none = registered([])
	expect(none.size).toBeGreaterThan(100)
	expect(none.has(decodeGap) && none.has(rolePathGap) && none.has(newerGap)).toBe(true)
	expect(failing(none)).toEqual([])

	const two = registered([
		{ case: decodeGap, because: "a planted gap" },
		{ case: rolePathGap, because: "a second" },
	])
	expect([...two.keys()]).toEqual([...none.keys()])
	expect(failing(two).sort()).toEqual([decodeGap, rolePathGap].sort())
	// Every other case is registered as it is with no gaps (plain, or skipped for a reason that is no gap).
	for (const [title, kind] of two) if (title !== decodeGap && title !== rolePathGap) expect([title, kind]).toEqual([title, none.get(title)])

	// A second set: one gap alone.
	const one = registered([{ case: newerGap, because: "a planted gap" }])
	expect([...one.keys()]).toEqual([...none.keys()])
	expect(failing(one)).toEqual([newerGap])

	// A gap naming no case is refused.
	expect(() => registered([{ case: "no such case", because: "a typo" }])).toThrow("no such case")
})

it("#505: a known gap naming a case the store skips is refused, naming it", () => {
	// The memory store has no `reopen`, so this case is skipped for it.
	const skippedCase = "over the same data, it decodes once the registry learns the tag"
	recorded.length = 0
	Store.Conformance.suite({ name: "memory", layer: Memory.layer, capabilities: Store.Conformance.everyCapability, views })
	expect(recorded.some(({ title, variant }) => title === skippedCase && kindOf(variant) === "skipped")).toBe(true)
	expect(() =>
		Store.Conformance.suite({
			name: "memory",
			layer: Memory.layer,
			capabilities: Store.Conformance.everyCapability,
			views,
			knownGaps: [{ case: skippedCase, because: "a planted gap" }],
		})
	).toThrow(`knownGaps names a case this store skips: "${skippedCase}"`)
})

it("a known gap naming a case of a trailing skipped describe is refused as skipped, not as no case", () => {
	// Without `syncInbox`, the export contract, the suite's last describe, is skipped whole. The memory store has an
	// inbox, so the flags are cast to say it lacks one.
	const exportCase = "export, wipe, import: the same events in the same order, each with its payload revision"
	const capabilities = { ...Store.Conformance.everyCapability, syncInbox: false } as unknown as typeof Store.Conformance.everyCapability
	recorded.length = 0
	Store.Conformance.suite({ name: "memory", layer: Memory.layer, capabilities, views })
	expect(recorded.some(({ title, variant }) => title === exportCase && kindOf(variant) === "skipped")).toBe(true)
	expect(() =>
		Store.Conformance.suite({
			name: "memory",
			layer: Memory.layer,
			capabilities,
			views,
			knownGaps: [{ case: exportCase, because: "a planted gap" }],
		})
	).toThrow(`knownGaps names a case this store skips: "${exportCase}"`)
})
