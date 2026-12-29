/**
 * #501 (X-3): a value constructor is `make`. A draft chain is made with `DraftEventChain.make(registry)`, and
 * `DraftEventChain.create` is gone.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Registry from "../Registry.js"

const registry = Registry.define({
	Shipping: {
		CustomerSignedUp: { payload: { name: S.String }, oneFactPer: ["name"] },
		ShipmentBooked: {
			payload: { reference: S.String },
			backlinks: { customer: "CustomerSignedUp" },
			oneFactPer: ["reference"],
		},
		InvoiceIssued: {
			payload: { number: S.String },
			backlinks: { customer: "CustomerSignedUp" },
			oneFactPer: ["number"],
		},
	},
})

type Shipping = typeof registry

describe("#501: DraftEventChain.make", () => {
	it.effect("#501: a draft chain is made with DraftEventChain.make, and create is gone", () =>
		Effect.gen(function* () {
			const make: (registry: Shipping) => DraftEventChain<Shipping> = DraftEventChain.make

			const one = make(registry).add({ tag: "CustomerSignedUp", payload: { name: "Acme" }, backlinks: {} })
			const single = yield* Effect.gen(function* () {
				const store = yield* EventStore
				return yield* store.append(one)
			}).pipe(Effect.provide(Memory.layer(registry)))
			expect(single.all).toHaveLength(1)

			const three = make(registry)
				.add("customer", { tag: "CustomerSignedUp", payload: { name: "Globex" }, backlinks: {} })
				.add("shipment", (ctx) => ({
					tag: "ShipmentBooked",
					payload: { reference: "SH-1" },
					backlinks: { customer: ctx.refs.customer },
				}))
				.add("invoice", (ctx) => ({
					tag: "InvoiceIssued",
					payload: { number: "INV-1" },
					backlinks: { customer: ctx.refs.customer },
				}))
			const { appended, invoice } = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const appended = yield* store.append(three)
				const invoice = yield* store.getById(appended.ids.invoice)
				return { appended, invoice }
			}).pipe(Effect.provide(Memory.layer(registry)))
			expect(appended.all).toHaveLength(3)
			expect(invoice.tag).toBe("InvoiceIssued")
			expect(invoice.backlinks).toEqual({ customer: appended.ids.customer })

			expect("create" in DraftEventChain).toBe(false)
		})
	)
})

/**
 * #371 (G8b, CH-2): a chain's input slots and named nodes are read as properties, `required` and `defined`, not
 * through `getRequiredInputs()`, `getDefinedNodes()` and `hasUnsatisfiedInputs()`.
 */
describe("#371: a chain's readers", () => {
	it.fails("#371: a chain's slots and nodes are properties, required and defined", () => {
		const book = DraftEventChain.make(registry).add("shipment", (ctx) => ({
			tag: "ShipmentBooked",
			payload: { reference: "R1" },
			backlinks: { customer: ctx.input("customer", "CustomerSignedUp") },
		}))
		// @ts-expect-error #371: not built yet
		expect(book.required).toEqual([{ name: "customer", tag: "CustomerSignedUp" }])
		// @ts-expect-error #371: not built yet
		expect(book.defined).toEqual([{ name: "shipment", tag: "ShipmentBooked" }])

		const signUp = DraftEventChain.make(registry).add("customer", {
			tag: "CustomerSignedUp",
			payload: { name: "Ada" },
			backlinks: {},
		})
		const composed = signUp.compose(book, { customer: "customer" })
		// @ts-expect-error #371: not built yet
		expect(composed.required).toEqual([])
		// @ts-expect-error #371: not built yet
		const defined: ReadonlyArray<{ name: string; tag: string }> = composed.defined
		expect([...defined].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
			{ name: "customer", tag: "CustomerSignedUp" },
			{ name: "shipment", tag: "ShipmentBooked" },
		])

		for (const chain of [book, signUp, composed]) {
			for (const reader of ["getRequiredInputs", "getDefinedNodes", "hasUnsatisfiedInputs"]) {
				expect(reader in chain, reader).toBe(false)
			}
		}
	})
})
