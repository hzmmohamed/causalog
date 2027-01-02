/**
 * #684 (L09b): `Causalog.UnitLayout(id, { model, jurisdiction?, locationHint? })`, the deploy step over
 * `CausalogCloudflare.unit` (#233). It records, in the stack's state, the class the unit is declared as
 * (`<Model>Unit`), the layout this build's unit store brings an object to (`UnitStore.describe().layout`), and the
 * placement (`jurisdiction`, `locationHint`). A deploy step cannot read an object's storage, so the deploy compares
 * with what the state recorded: older code over a newer unit is refused, as `StoreSchema` refuses it
 * (`StoreLayoutTooNew`), and so is a change that would reach a different, empty object and leave the events in the old
 * one. What these tests ask of it, beside what the block names:
 *
 * ```text
 * Causalog.UnitLayout(id, options): a resource of type Causalog.UnitLayout, its provider in Causalog.providers()
 *   the state's props      className, layout, jurisdiction, locationHint, each plain data
 *   a change of jurisdiction or of the model's name
 *                          fails the plan with UnitDataLeftBehind (its _tag), whose message names both values (a
 *                          jurisdiction quoted, none as "no jurisdiction"; a model by its name) and says the events
 *                          would stay in the old object; its `override` is what to add to the
 *                          options to make that one change anyway
 *   the output             what a deploy reports for the resource: its notes (Alchemy's apply.resource.note) and
 *                          its log lines
 * ```
 *
 * Stacks are planned in process, with no database and no host: the resource reaches no object at deploy time, so the
 * stand-in host of `CloudflareUnit.test.ts` has nothing to serve here. C3 records every request made while the stack
 * deploys instead: deleting a Durable Object's storage from a deploy is a request to Cloudflare's API.
 *
 * Until `@causalog/alchemy` depends on `@causalog/do`, the unit store is imported from its source.
 */
import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import { Effect, Layer, Logger } from "effect"

import { Model } from "causalog"
import { StoreLayoutTooNew } from "causalog/store"
import { libraryRegistry } from "@causalog/testing/store"

import * as Causalog from "../index.js"
import { AlchemyContext, Apply, InMemoryState, Plan, Stack, Stage } from "../internal/alchemy.js"
import { UnitStore } from "../../../do/src/index.js"
import { bare, library, OpenLoans } from "./fixtures.js"

/** The layout this build's unit store brings an object to. */
const UNIT_LAYOUT = UnitStore.describe().layout

/** The library model under another name: its unit is another class, so another object. */
const catalogue = () => Model.make("Catalogue", { events: libraryRegistry, commands: [], queries: [OpenLoans], rules: [] })

/** What a stack's program needs: the package's providers and the stack services. */
type Program<A> = Effect.Effect<A, never, any>

/** One resource's row in the stack's state. */
interface Row {
	readonly resourceType: string
	props: Record<string, unknown>
}

/**
 * A stack as `harness.ts` runs it (in process, the local providers, its state in memory), which also keeps what each
 * deploy reported: the notes providers attach to their resources and the log lines they write.
 */
const reportingStack = () => {
	const state = {}
	const outputs = {}
	const reported: Array<string> = []
	const reporter = Logger.make<unknown, void>(({ message }) => {
		for (const part of Array.isArray(message) ? message : [message]) {
			if (typeof part === "string") reported.push(part)
			else if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "apply.resource.note")
				reported.push(String((part as { message?: unknown }).message))
		}
	})
	const run = <A, B>(program: Program<A>, then: (plan: Plan.Plan) => Effect.Effect<B, unknown, any>) =>
		Effect.gen(function* () {
			const compiled = yield* Stack(
				"Test",
				{ providers: Causalog.providers(), state: InMemoryState.inMemoryState(state as never, outputs as never) },
				program
			)
			const plan = yield* Plan.make(compiled).pipe(Effect.provideContext(compiled.services))
			return yield* then(plan).pipe(Effect.provideContext(compiled.services))
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Layer.mergeAll(
					Layer.succeed(Stage, "test"),
					Layer.succeed(AlchemyContext, { dotAlchemy: ".alchemy", dev: true, adopt: false })
				)
			),
			Effect.provide(Logger.layer([reporter]))
		)
	/** Each resource's action by logical id, those the plan deletes included. */
	const actionsOf = (plan: Plan.Plan): Record<string, string> => ({
		...Object.fromEntries(Object.entries(plan.resources).map(([fqn, node]) => [fqn, node.action])),
		...Object.fromEntries(Object.keys(plan.deletions).map((fqn) => [fqn, "delete"])),
	})
	/** Each resource's row in the state, by logical id. */
	const rows = (): Record<string, Row> =>
		Object.fromEntries(
			Object.values(state as Record<string, Record<string, Record<string, Row>>>).flatMap((stages) =>
				Object.values(stages).flatMap((byId) => Object.entries(byId))
			)
		)
	return {
		rows,
		/** What the deploys so far reported, one line each; `clear` empties it. */
		reported: () => reported.join("\n"),
		clear: () => void reported.splice(0),
		plan: <A>(program: Program<A>) => run(program, (plan) => Effect.succeed(actionsOf(plan))),
		deploy: <A>(program: Program<A>) =>
			run(program, (plan) =>
				Effect.map(Apply.apply(plan) as Effect.Effect<unknown, unknown, any>, (output) => ({ actions: actionsOf(plan), output }))
			),
	}
}

/** A deploy error's tag and message. */
const describeError = (error: unknown): { readonly tag: unknown; readonly message: string } => ({
	tag: (error as { readonly _tag?: unknown })._tag,
	message: String((error as { readonly message?: unknown }).message),
})

describe("Causalog.UnitLayout", () => {
	it.effect.fails("#684: a deploy that would put older code over a newer unit is refused", () =>
		Effect.gen(function* () {
			const stack = reportingStack()
			// @ts-expect-error #684: not built yet
			const units = () => Causalog.UnitLayout("Units", { model: library(), locationHint: "weur" })

			// The first deploy records the class, the layout and the placement.
			expect((yield* stack.deploy(units())).actions).toEqual({ Units: "create" })
			const recorded = stack.rows()["Units"]!
			expect(recorded.resourceType).toBe("Causalog.UnitLayout")
			expect(recorded.props).toMatchObject({ className: "LibraryUnit", layout: UNIT_LAYOUT, locationHint: "weur" })
			expect(recorded.props["jurisdiction"]).toBeUndefined()

			// The same again plans nothing.
			expect(yield* stack.plan(units())).toEqual({ Units: "noop" })
			expect((yield* stack.deploy(units())).actions).toEqual({ Units: "noop" })

			// A jurisdiction is recorded as given.
			const inEu = reportingStack()
			// @ts-expect-error #684: not built yet
			yield* inEu.deploy(Causalog.UnitLayout("Units", { model: library(), jurisdiction: "eu" }))
			expect(inEu.rows()["Units"]!.props).toMatchObject({ className: "LibraryUnit", layout: UNIT_LAYOUT, jurisdiction: "eu" })

			// A newer build deployed the unit at one layout above this build's: the plan fails naming both, and applies nothing.
			recorded.props["layout"] = UNIT_LAYOUT + 1
			const before = structuredClone(stack.rows())
			const tooNew = yield* Effect.flip(stack.deploy(units()))
			expect(tooNew).toBeInstanceOf(StoreLayoutTooNew)
			expect((tooNew as StoreLayoutTooNew).recorded).toBe(UNIT_LAYOUT + 1)
			expect((tooNew as StoreLayoutTooNew).known).toBe(UNIT_LAYOUT)
			expect((tooNew as StoreLayoutTooNew).message).toContain(`layout ${UNIT_LAYOUT + 1}, newer than the ${UNIT_LAYOUT} this code knows`)
			expect(stack.rows()).toEqual(before)

			// An older build deployed it at one below: an update, and the unit upgrades at its next request.
			stack.rows()["Units"]!.props["layout"] = UNIT_LAYOUT - 1
			expect(yield* stack.plan(units())).toEqual({ Units: "update" })
			stack.clear()
			expect((yield* stack.deploy(units())).actions).toEqual({ Units: "update" })
			expect(stack.rows()["Units"]!.props["layout"]).toBe(UNIT_LAYOUT)
			expect(stack.reported()).toMatch(/next request/)
		})
	)

	it.effect.fails("#684: a deploy that would leave the unit's data behind is refused", () =>
		Effect.gen(function* () {
			/** A stack whose unit was deployed with `first`; `then` is planned over it and must fail. */
			const refused = (first: Record<string, unknown>, then: Record<string, unknown>) =>
				Effect.gen(function* () {
					const stack = reportingStack()
					// @ts-expect-error #684: not built yet
					yield* stack.deploy(Causalog.UnitLayout("Units", { model: library(), ...first }))
					const before = structuredClone(stack.rows())
					// @ts-expect-error #684: not built yet
					const error = yield* Effect.flip(stack.plan(Causalog.UnitLayout("Units", { model: library(), ...then })))
					expect(stack.rows()).toEqual(before)
					return { stack, error }
				})
			const leftBehind = /events would stay in the old object/

			// No jurisdiction to "eu": the unit in "eu" is a new, empty object.
			const intoEu = describeError((yield* refused({}, { jurisdiction: "eu" })).error)
			expect(intoEu.tag).toBe("UnitDataLeftBehind")
			expect(intoEu.message).toContain('"eu"')
			expect(intoEu.message).toMatch(/no jurisdiction/)
			expect(intoEu.message).toMatch(leftBehind)

			// "eu" to "us".
			const { stack, error } = yield* refused({ jurisdiction: "eu" }, { jurisdiction: "us" })
			const euToUs = describeError(error)
			expect(euToUs.tag).toBe("UnitDataLeftBehind")
			expect(euToUs.message).toContain('"eu"')
			expect(euToUs.message).toContain('"us"')
			expect(euToUs.message).toMatch(leftBehind)

			// The model renamed: its unit is another class, so another object.
			const renamed = reportingStack()
			// @ts-expect-error #684: not built yet
			yield* renamed.deploy(Causalog.UnitLayout("Units", { model: library() }))
			// @ts-expect-error #684: not built yet
			const rename = describeError(yield* Effect.flip(renamed.plan(Causalog.UnitLayout("Units", { model: catalogue() }))))
			expect(rename.tag).toBe("UnitDataLeftBehind")
			expect(rename.message).toContain("Library")
			expect(rename.message).toContain("Catalogue")
			expect(rename.message).toMatch(leftBehind)

			// The location hint changed: an update, and an existing unit does not move.
			const hinted = reportingStack()
			// @ts-expect-error #684: not built yet
			yield* hinted.deploy(Causalog.UnitLayout("Units", { model: library(), locationHint: "weur" }))
			// @ts-expect-error #684: not built yet
			const moved = Causalog.UnitLayout("Units", { model: library(), locationHint: "enam" })
			expect(yield* hinted.plan(moved)).toEqual({ Units: "update" })
			hinted.clear()
			expect((yield* hinted.deploy(moved)).actions).toEqual({ Units: "update" })
			expect(hinted.reported()).toMatch(/does not move/)

			// The error's documented override, given for that one change, lets the plan pass.
			const override = (error as { readonly override?: unknown }).override
			expect(typeof override).toBe("object")
			expect(euToUs.message).toContain(Object.keys(override as object)[0]!)
			const anyway = { model: library(), jurisdiction: "us", ...(override as object) }
			// @ts-expect-error #684: not built yet
			expect(yield* stack.plan(Causalog.UnitLayout("Units", anyway))).toEqual({ Units: "update" })
			// It is for that change alone: the same override does not let the model be renamed as well.
			// @ts-expect-error #684: not built yet
			const alsoRenamed = describeError(yield* Effect.flip(stack.plan(Causalog.UnitLayout("Units", { ...anyway, model: catalogue() }))))
			expect(alsoRenamed.tag).toBe("UnitDataLeftBehind")
		})
	)

	it.effect.fails("#684: removing the resource keeps the unit's events", () =>
		Effect.gen(function* () {
			// Every request the deploys make: deleting an object's storage is a request to Cloudflare's API.
			const requests: Array<{ readonly method: string; readonly url: string; readonly body: string }> = []
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const request = new Request(input, init)
				requests.push({ method: request.method, url: request.url, body: await request.clone().text() })
				return new Response(null, { status: 404 })
			})
			const deletes = () =>
				requests.filter(({ method, url, body }) => method === "DELETE" || /durable_objects/.test(url) || /deleted_classes/.test(body))
			yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()))

			const gate = Causalog.Gate("LibraryGate", { model: bare(libraryRegistry) })
			// @ts-expect-error #684: not built yet
			const units = () => Causalog.UnitLayout("Units", { model: library(), jurisdiction: "eu", locationHint: "weur" })

			// Taken out of the stack, the gate staying.
			const stack = reportingStack()
			yield* stack.deploy(Effect.andThen(gate, units()))
			// Every prop in the state survives a JSON round trip.
			for (const row of Object.values(stack.rows())) expect(JSON.parse(JSON.stringify(row.props))).toEqual(row.props)
			stack.clear()
			expect((yield* stack.deploy(gate)).actions).toEqual({ LibraryGate: "noop", Units: "delete" })
			expect(stack.rows()["Units"]).toBeUndefined()
			expect(stack.reported()).toMatch(/events/)
			expect(stack.reported()).toMatch(/still/)
			expect(deletes()).toEqual([])

			// The stack destroyed: nothing is left in it.
			const destroyed = reportingStack()
			yield* destroyed.deploy(units())
			destroyed.clear()
			expect((yield* destroyed.deploy(Effect.void)).actions).toEqual({ Units: "delete" })
			expect(destroyed.rows()).toEqual({})
			expect(destroyed.reported()).toMatch(/events/)
			expect(destroyed.reported()).toMatch(/still/)
			expect(deletes()).toEqual([])
		}).pipe(Effect.scoped)
	)
})
