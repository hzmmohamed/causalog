/**
 * #502 (API G4f, DP-4): one pair of names for the deployed and the wanted side of a deploy, `previous` and
 * `next`, as `Registry.incompatibilities` says, across `Deployment.diff` and `Deployment.evolutionOf`; and the
 * direction each of them runs in, which the names do not change.
 */
import { describe, expect, it } from "@effect/vitest"

import { Deployment, Registry } from "../index.js"
import * as Model from "../Model.js"
import { libraryRegistry } from "./libraryFixture.js"

const PAIR = /^(function\s*\w*\s*)?\(previous, next\)/

describe("#502: the deployment's names", () => {
	it("#502: the deployed and the wanted side are previous and next everywhere", () => {
		// The pattern takes an arrow function's and a function's parameters, and no other pair.
		expect(PAIR.test("(previous, next) => {")).toBe(true)
		expect(PAIR.test("function evolution(previous, next) {")).toBe(true)
		expect(PAIR.test("(a, b) => {")).toBe(false)

		expect({
			diff: PAIR.test(String(Deployment.diff)),
			evolutionOf: PAIR.test(String(Deployment.evolutionOf)),
			incompatibilities: PAIR.test(String(Registry.incompatibilities)),
		}).toEqual({ diff: true, evolutionOf: true, incompatibilities: true })
	})

	it("#502: a deploy's changes and incompatibilities still run from the deployed side to the wanted side", () => {
		const model = Model.make("Library", { events: libraryRegistry, commands: [], queries: [], rules: [] })
		const store = { table: "events", ddlHash: "ddl", layout: 1, syncTable: false }
		const first = Deployment.manifest(model, { store })
		const second = Deployment.manifest(model, { store: { ...store, layout: 2 } })
		expect(Deployment.diff(first, second)).toEqual([{ _tag: "StoreChanged", field: "layout", from: 1, to: 2 }])
		expect(Deployment.diff(second, first)).toEqual([{ _tag: "StoreChanged", field: "layout", from: 2, to: 1 }])
		expect(Deployment.diff(first, first)).toEqual([])

		const d = Registry.describe(libraryRegistry)
		const removed = Object.keys(d).sort()[0]!
		expect(removed).toBe("BookAdded")
		const less = Object.fromEntries(Object.entries(d).filter(([tag]) => tag !== removed))
		const found = Deployment.evolutionOf(d, less)
		expect(found).toHaveLength(1)
		expect(found[0]!._tag).toBe("RegistryIncompatible")
		expect(found[0]!.incompatibility).toMatchObject({ _tag: "TagRemoved", tag: "BookAdded" })
		expect(Deployment.evolutionOf(less, d)).toEqual([])
	})
})
