/**
 * The creating-event rule (T36a): a declared table is order-independent by
 * construction only if every tag that writes it without creating its row
 * always has a creating tag in its ancestor closure, through required
 * backlinks.
 */
import { describe, expect, it } from "vitest"

import * as CreatingEvent from "../CreatingEvent.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"

const shipping = Registry.define({
	Orders: {
		OrderPlaced: { payload: {}, oneFactPer: [] },
		CustomerJoined: { payload: {}, oneFactPer: [] },
		OrderRenamed: { payload: {}, backlinks: { order: "OrderPlaced" }, oneFactPer: [] },
	},
	Shipping: {
		ShipmentBooked: { payload: {}, backlinks: { order: "OrderPlaced" }, oneFactPer: ["order"] },
		// Two hops: every label descends from an order through its shipment.
		LabelPrinted: { payload: {}, backlinks: { shipment: "ShipmentBooked" }, oneFactPer: [] },
		// A union: only when every member descends from an order.
		Flagged: {
			payload: {},
			backlinks: { about: ["OrderPlaced", "CustomerJoined"] },
			oneFactPer: [],
		},
		Rerouted: {
			payload: {},
			backlinks: { about: ["OrderRenamed", "ShipmentBooked"] },
			oneFactPer: [],
		},
	},
	Notes: {
		NoteAdded: {
			payload: {},
			backlinks: { about: Registry.optional("OrderPlaced") },
			oneFactPer: [],
		},
	},
})

describe("CreatingEvent.check", () => {
	it("passes when every writing tag descends from the creating tag (directly, in two hops, through every union member)", () => {
		const tables = [
			{
				table: "orders",
				creates: ["OrderPlaced"],
				writes: ["OrderPlaced", "OrderRenamed", "ShipmentBooked", "LabelPrinted", "Rerouted"],
			},
		]
		expect(CreatingEvent.check(shipping, tables)).toEqual([])
		expect(CreatingEvent.byConstruction(shipping, tables)).toBe(true)
	})

	it("names the tags that can arrive first: an optional backlink, a union member that does not descend, a root", () => {
		const violations = CreatingEvent.check(shipping, [
			{
				table: "orders",
				creates: ["OrderPlaced"],
				writes: ["NoteAdded", "Flagged", "CustomerJoined", "OrderRenamed"],
			},
		])
		expect(violations.map((v) => [v.tag, v.reason])).toEqual([
			["CustomerJoined", "NOT_DESCENDED"],
			["Flagged", "NOT_DESCENDED"],
			["NoteAdded", "NOT_DESCENDED"],
		])
		expect(violations[0]?.message).toContain("orders")
		expect(violations[0]?.message).toContain("OrderPlaced")
	})

	it("accepts any of several creating tags, and flags an unknown tag", () => {
		expect(
			CreatingEvent.check(shipping, [
				{ table: "parties", creates: ["OrderPlaced", "CustomerJoined"], writes: ["Flagged"] },
			])
		).toEqual([])
		expect(
			CreatingEvent.check(shipping, [{ table: "t", creates: ["OrderPlaced"], writes: ["Nope"] }]).map(
				(v) => v.reason
			)
		).toEqual(["UNKNOWN_TAG"])
	})

	it("on the library fixture: a loans table created by BookLoaned and closed by BookReturned is by construction", () => {
		expect(
			CreatingEvent.check(libraryRegistry, [
				{ table: "loans", creates: ["BookLoaned"], writes: ["BookLoaned", "BookReturned"] },
			])
		).toEqual([])
		// Backwards: a loan never descends from its return.
		expect(
			CreatingEvent.check(libraryRegistry, [
				{ table: "loans", creates: ["BookReturned"], writes: ["BookLoaned"] },
			]).map((v) => v.tag)
		).toEqual(["BookLoaned"])
	})
})
