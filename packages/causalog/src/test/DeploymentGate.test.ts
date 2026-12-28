/**
 * The deploy gate in the core (#434, API G7b): the manifest carries the registry description, and
 * `Deployment.check` and `Deployment.gate` report the rule lock, registry evolution, registry skew and the
 * domain lint as tagged findings. The lock and the baseline are read by path through Effect's `FileSystem`, here a
 * file system in memory built on `FileSystem.layerNoop`, as `Backup.test.ts` builds one.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, FileSystem, PlatformError, Schema as S } from "effect"
import { TestClock } from "effect/testing"

import * as Deployment from "../Deployment.js"
import * as DomainLint from "../DomainLint.js"
import * as DomainMap from "../DomainMap.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"
import * as Rule from "../Rule.js"
import { company, companyDomains } from "./modelFixtures.js"

import type { Layer } from "effect"

/** A store's structure, as `Postgres.describe` reports it. */
const store = { table: "events", ddlHash: "sha256:ddl", layout: 7, syncTable: false }

/**
 * A file system in memory holding `files`: an absent path fails as the platform does (`NotFound`), so a reader
 * that checks `exists` first and one that reads and handles the failure see the same files.
 */
const memoryFileSystem = (files: Readonly<Record<string, string>>): Layer.Layer<FileSystem.FileSystem> => {
	const held = new Map(Object.entries(files))
	const notFound = (method: string, path: string) =>
		PlatformError.systemError({
			_tag: "NotFound",
			module: "FileSystem",
			method,
			pathOrDescriptor: path,
			description: "no such file or directory",
		})
	const text = (method: string, path: string) => {
		const found = held.get(path)
		return found === undefined ? Effect.fail(notFound(method, path)) : Effect.succeed(found)
	}
	return FileSystem.layerNoop({
		exists: (path) => Effect.succeed(held.has(path)),
		access: (path) => (held.has(path) ? Effect.void : Effect.fail(notFound("access", path))),
		readFileString: (path) => text("readFileString", path),
		readFile: (path) => Effect.map(text("readFile", path), (found) => new TextEncoder().encode(found)),
	})
}

/** `effect` run on the file system `files`: a reader's requirements stay typed inside a generator. */
const inFiles = <A, E>(files: Layer.Layer<FileSystem.FileSystem>, effect: Effect.Effect<A, E, FileSystem.FileSystem>): Effect.Effect<A, E> =>
	Effect.provide(effect, files)

/** An effect that needs no service, typed as one. */
const serviceFree = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> => effect

// ============================================================================
// A model with two rules (C2, C7)
// ============================================================================

const { Query, Filter, Id } = Model.kit(company)

const Issues = Query.make("Issues", {
	description: "How many times a device was issued.",
	params: { device: Id("DeviceRegistered") },
	sources: ({ device }) => Filter.tag("DeviceIssued").tracesTo(device, { via: "device" }),
	fold: (f) => f.count(),
	bound: { events: 100 },
})

const OneIssuePerDevice = Rule.always("OneIssuePerDevice", {
	over: Issues,
	forEach: "DeviceRegistered",
	holds: (issued) => issued <= 1,
})

/** `OneIssuePerDevice` with its `holds` changed: two issues per device pass. */
const OneIssuePerDeviceWeakened = Rule.always("OneIssuePerDevice", {
	over: Issues,
	forEach: "DeviceRegistered",
	holds: (issued) => issued <= 2,
})

const SomeDeviceIssued = Rule.sometimes("SomeDeviceIssued", {
	over: Issues,
	forEach: "DeviceRegistered",
	holds: (issued) => issued >= 1,
})

const ruled = (rules: ReadonlyArray<typeof OneIssuePerDevice | typeof SomeDeviceIssued>) =>
	Model.make("Company", { events: company, commands: [], queries: [Issues], rules: [...rules] })

const LOCK = "/locks/m.lock.json"

// ============================================================================
// Registries a deploy evolves between (C3) and a device registry (C4)
// ============================================================================

/** A model of a registry alone. */
const bare = (name: string, registry: Parameters<typeof Model.make>[1]["events"]) =>
	Model.make(name, { events: registry, commands: [], queries: [], rules: [] })

const r1Domains = {
	Catalog: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		BookShelved: { payload: { shelf: S.String }, backlinks: { book: "BookAdded" }, oneFactPer: ["book"] },
	},
} as const

/** R1: two tags, `BookAdded` at revision 0. */
const r1 = Registry.define(r1Domains)

/** R2: R1 with `BookShelved` removed. */
const r2 = Registry.define({ Catalog: { BookAdded: r1Domains.Catalog.BookAdded } })

/** R1 with `BookAdded`'s `title` field turned from a string into a number, at payload revision 1. */
const r1Retyped = r1.revisePayload("BookAdded", {
	payload: S.Struct({ title: S.Number }),
	upcast: (old) => ({ title: old.title.length }),
})

/** A registry that reads `X` at revision 1. */
const xAtRevision1 = Registry.define({ Devices: { X: { payload: { n: S.Number }, oneFactPer: ["n"] } } }).revisePayload("X", {
	payload: S.Struct({ n: S.Number, note: S.String }),
	upcast: (old) => ({ ...old, note: "" }),
})

/** The instant the TestClock is set to. */
const T = Date.parse("2026-12-22T12:00:00.000Z")
const DAY = 24 * 60 * 60 * 1000

/** What a hub records of a device: its registry's fingerprint and the revision it writes of each tag. */
interface Recorded {
	readonly fingerprint: string
	readonly revisions: Readonly<Record<string, number>>
}

/** `devices.recorded`: lists `listed`, and records each `since` it was given. */
const recorder = (listed: ReadonlyArray<Recorded>) => {
	const given: Array<unknown> = []
	const recorded = (since: DateTime.Utc) => Effect.sync(() => (given.push(since), listed))
	return { given, recorded }
}

/**
 * A device on the published `fp` writing `X` at revision 2, one on the published `fp-current` writing `X` at the
 * revision the registry reads, and one on a fingerprint no build has.
 */
const stranding: ReadonlyArray<Recorded> = [
	{ fingerprint: "fp", revisions: { X: 2 } },
	{ fingerprint: "fp-current", revisions: { X: 1 } },
	{ fingerprint: "fp-unpublished", revisions: { X: 5 } },
]

/** The fingerprints of the published builds. */
const published = ["fp", "fp-current"]

describe("Deployment's gate (#434)", () => {
	it("#434: the manifest carries the registry description", () => {
		const companyModel = Model.make("Company", { events: company, commands: [], queries: [], rules: [] })
		const assetsRegistry = Registry.define({ Assets: companyDomains.Assets })
		const assetsModel = bare("Assets", assetsRegistry)

		for (const [model, registry] of [
			[companyModel, company],
			[assetsModel, assetsRegistry],
		] as const) {
			const manifest = Deployment.manifest(model, { store })
			expect(manifest.version).toBe(2)
			expect(manifest.registry.description).toEqual(Registry.describe(registry))
			expect(manifest.registry.fingerprint).toBe(Registry.fingerprint(registry))
			const encoded = S.encodeSync(Deployment.Manifest)(manifest)
			expect(S.decodeUnknownSync(Deployment.Manifest)(JSON.parse(JSON.stringify(encoded)))).toEqual(manifest)
		}
		// The two descriptions differ, so neither assertion holds by accident.
		expect(Registry.describe(assetsRegistry)).not.toEqual(Registry.describe(company))
	})

	it.effect("#434: check reports a broken rule lock as RuleLockBroken", () =>
		Effect.gen(function* () {
			const model = ruled([OneIssuePerDevice, SomeDeviceIssued])
			const lock: string = Deployment.Lock.render(yield* serviceFree(Deployment.Lock.of(model)))
			const files = memoryFileSystem({ [LOCK]: lock })

			const kept = yield* inFiles(files, Deployment.check(model, { lock: LOCK }))
			expect(kept).toEqual([])

			const changed = yield* inFiles(files, Deployment.check(ruled([OneIssuePerDeviceWeakened, SomeDeviceIssued]), { lock: LOCK }))
			expect(changed).toEqual([expect.objectContaining({ _tag: "RuleLockBroken", rule: "OneIssuePerDevice", problem: "text" })])

			const removed = yield* inFiles(files, Deployment.check(ruled([SomeDeviceIssued]), { lock: LOCK }))
			expect(removed).toEqual([expect.objectContaining({ _tag: "RuleLockBroken", rule: "OneIssuePerDevice", problem: "missing" })])
		})
	)

	it.effect("#434: check reports registry evolution against the previous manifest", () =>
		Effect.gen(function* () {
			const files = memoryFileSystem({})
			for (const [before, after] of [
				[r1, r2],
				[r1Retyped, r1],
			] as const) {
				const model1 = bare("Catalog", before)
				const model2 = bare("Catalog", after)
				const previous = Deployment.manifest(model1, { store })
				const expected = Registry.evolution(Registry.describe(before), Registry.describe(after))[0]
				expect(expected).toBeDefined()

				const found = yield* inFiles(files, Deployment.check(model2, { previous }))
				expect(found).toContainEqual(expect.objectContaining({ _tag: "RegistryIncompatible", incompatibility: expected }))

				const unchanged = yield* inFiles(files, Deployment.check(model1, { previous }))
				expect(unchanged).toEqual([])
			}
		})
	)

	it.effect("#434: check reports a device the registry would strand, seen within the window", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T)
			const model = bare("Devices", xAtRevision1)
			const files = memoryFileSystem({})
			for (const [seen, days] of [
				[{ within: "30 days" }, 30],
				[{ within: "2 days" }, 2],
				[undefined, 30],
			] as const) {
				const { given, recorded } = recorder(stranding)
				const devices = { recorded, published, ...(seen === undefined ? {} : { seen }) }

				const found = yield* inFiles(files, Deployment.check(model, { devices }))
				expect(found).toEqual([expect.objectContaining({ _tag: "DevicesStranded", fingerprint: "fp", tag: "X", revision: 2 })])

				expect(given).toHaveLength(1)
				const since = given[0]
				expect(DateTime.isDateTime(since) && DateTime.isUtc(since)).toBe(true)
				expect(DateTime.toEpochMillis(since as DateTime.Utc)).toBe(T - days * DAY)
			}
		})
	)

	it.effect("#434: an unreadable lock or baseline is an error, not a finding", () =>
		Effect.gen(function* () {
			const model = ruled([OneIssuePerDevice, SomeDeviceIssued])
			const files = memoryFileSystem({ "/locks/bad.lock.json": "not json" })

			const absent = yield* Effect.flip(inFiles(files, Deployment.check(model, { lock: "/locks/absent.lock.json" })))
			expect(absent).toMatchObject({ _tag: "LockUnreadable", path: "/locks/absent.lock.json" })

			const notJson = yield* Effect.flip(inFiles(files, Deployment.check(model, { lock: "/locks/bad.lock.json" })))
			expect(notJson).toMatchObject({ _tag: "LockUnreadable", path: "/locks/bad.lock.json" })

			const noBaselineCheck = inFiles(files, Deployment.check(model, { domains: { baseline: "/domains/absent.txt" } }))
			const noBaseline = yield* Effect.flip(noBaselineCheck)
			expect(noBaseline).toMatchObject({ _tag: "BaselineUnreadable", path: "/domains/absent.txt" })
		})
	)

	it.effect("#434: check reports a domain lint finding", () =>
		Effect.gen(function* () {
			const model = Model.make("Company", { events: company, commands: [], queries: [], rules: [] })
			const map = DomainMap.domainMap(company)
			const baseline = DomainLint.baselineOf(map)
			const link = DomainLint.baselineLine(map.links[0]!)
			const without = baseline
				.split("\n")
				.filter((line) => line !== link)
				.join("\n")
			expect(without).not.toEqual(baseline)
			const expected = DomainLint.checkDomainMap(map, without)
			expect(expected).toEqual([expect.objectContaining({ _tag: "NewLink", line: link })])

			const files = memoryFileSystem({ "/domains/full.txt": baseline, "/domains/without.txt": without })
			const kept = yield* inFiles(files, Deployment.check(model, { domains: { baseline: "/domains/full.txt" } }))
			expect(kept).toEqual([])

			const found = yield* inFiles(files, Deployment.check(model, { domains: { baseline: "/domains/without.txt" } }))
			expect(found).toEqual([expect.objectContaining({ _tag: "DomainLintUnaccepted", finding: expected[0] })])
		})
	)

	it.effect("#434: gate fails with GateFailed holding the findings", () =>
		Effect.gen(function* () {
			const locked = ruled([OneIssuePerDevice, SomeDeviceIssued])
			const weakened = ruled([OneIssuePerDeviceWeakened, SomeDeviceIssued])
			const lock: string = Deployment.Lock.render(yield* serviceFree(Deployment.Lock.of(locked)))
			const files = memoryFileSystem({ [LOCK]: lock })

			const findings = yield* inFiles(files, Deployment.check(weakened, { lock: LOCK }))
			expect(findings).toHaveLength(1)
			const failed = yield* Effect.flip(inFiles(files, Deployment.gate(weakened, { lock: LOCK })))
			expect(failed).toBeInstanceOf(Deployment.DeployRefused)
			expect(failed).toMatchObject({ findings, message: expect.stringContaining("OneIssuePerDevice") })

			yield* inFiles(files, Deployment.gate(locked, { lock: LOCK }))

			yield* TestClock.setTime(T)
			const { recorded } = recorder(stranding)
			const strandedGate = inFiles(files, Deployment.gate(bare("Devices", xAtRevision1), { devices: { recorded, published } }))
			const stranded = yield* Effect.flip(strandedGate)
			expect(stranded).toBeInstanceOf(Deployment.DeployRefused)
			expect(stranded).toMatchObject({
				findings: [expect.objectContaining({ _tag: "DevicesStranded", fingerprint: "fp", tag: "X", revision: 2 })],
			})
		})
	)
})

/** The names an entry exports: its own keys, and the keys of each namespace it exports. */
const namesOf = (entry: Readonly<Record<string, unknown>>): ReadonlyArray<string> =>
	Object.entries(entry).flatMap(([key, value]) =>
		Object.prototype.toString.call(value) === "[object Module]" ? [key, ...Object.keys(value as object)] : [key]
	)

describe("Deployment's gate, named by the rule (#523)", () => {
	it.effect("#523: a refused deploy is DeployRefused, its findings named by the rule", () =>
		Effect.gen(function* () {
			// A locked rule deleted: the gate refuses the deploy, with one RuleLockBroken.
			const locked = ruled([OneIssuePerDevice, SomeDeviceIssued])
			const lock: string = Deployment.Lock.render(yield* serviceFree(Deployment.Lock.of(locked)))
			const files = memoryFileSystem({ [LOCK]: lock })
			const refused = yield* Effect.flip(inFiles(files, Deployment.gate(ruled([SomeDeviceIssued]), { lock: LOCK })))
			expect(refused._tag).toBe("DeployRefused")
			expect(refused).toBeInstanceOf(Deployment.DeployRefused)
			expect(refused).toMatchObject({
				findings: [expect.objectContaining({ _tag: "RuleLockBroken", rule: "OneIssuePerDevice", problem: "missing" })],
			})

			// A domain-lint finding the baseline does not accept.
			const model = Model.make("Company", { events: company, commands: [], queries: [], rules: [] })
			const map = DomainMap.domainMap(company)
			const baseline = DomainLint.baselineOf(map)
			const link = DomainLint.baselineLine(map.links[0]!)
			const without = baseline
				.split("\n")
				.filter((line) => line !== link)
				.join("\n")
			const lintFiles = memoryFileSystem({ "/domains/without.txt": without })
			const unaccepted = yield* inFiles(lintFiles, Deployment.check(model, { domains: { baseline: "/domains/without.txt" } }))
			expect(unaccepted).toEqual([
				expect.objectContaining({ _tag: "DomainLintUnaccepted", finding: expect.objectContaining({ _tag: "NewLink", line: link }) }),
			])

			// A recently seen device the registry would strand.
			yield* TestClock.setTime(T)
			const { recorded } = recorder(stranding)
			const stranded = yield* inFiles(memoryFileSystem({}), Deployment.check(bare("Devices", xAtRevision1), { devices: { recorded, published } }))
			expect(stranded).toEqual([expect.objectContaining({ _tag: "DevicesStranded", fingerprint: "fp", tag: "X", revision: 2 })])

			// The root names the verdict by the rule.
			const root = namesOf(yield* Effect.promise(() => import("../index.js")))
			expect(root).toContain("DeployRefused")
			expect(root).not.toContain("GateFailed")
		})
	)
})

// ============================================================================
// #505 (RG-4, V-2): a gate finding carries its message, as every other finding does
// ============================================================================

describe("#505: the gate's findings", () => {
	it.effect.fails("#505: every finding of the deploy gate carries its message", () =>
		Effect.gen(function* () {
			const files = memoryFileSystem({})
			// The pairs of "#434: check reports registry evolution against the previous manifest".
			for (const [before, after] of [
				[r1, r2],
				[r1Retyped, r1],
			] as const) {
				const previous = Deployment.manifest(bare("Catalog", before), { store })
				const found = yield* inFiles(files, Deployment.check(bare("Catalog", after), { previous }))
				expect(found.length).toBeGreaterThan(0)
				for (const finding of found) {
					// @ts-expect-error #505: not built yet
					const message: unknown = finding.message
					expect(message).toBe(Deployment.describeFinding(finding))
					expect(finding._tag).toBe("RegistryIncompatible")
					if (finding._tag === "RegistryIncompatible") expect(message).toContain(finding.incompatibility.message)
				}
			}

			// The stranded device of "#434: check reports a device the registry would strand, seen within the window".
			yield* TestClock.setTime(T)
			const { recorded } = recorder(stranding)
			const stranded = yield* inFiles(files, Deployment.check(bare("Devices", xAtRevision1), { devices: { recorded, published, seen: { within: "30 days" } } }))
			expect(stranded).toHaveLength(1)
			// @ts-expect-error #505: not built yet
			const message: unknown = stranded[0]!.message
			expect(message).toBe(Deployment.describeFinding(stranded[0]!))
			expect(message).toContain("X")
			expect(message).toContain("fp")
		})
	)
})
