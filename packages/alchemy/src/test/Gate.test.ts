/**
 * `Graph.Gate` (L07) under `alchemy dev`: a deploy with nothing changed plans nothing; a weakened rule, a new
 * cross-domain link and an incompatible registry change each fail the plan, named; a deploy that would strand a
 * recently seen device fails, and a fingerprint no published build has is ignored (EV02).
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Schema as S } from "effect"

import * as Graph from "../index.js"
import { bare, library, libraryBlocks, revised, Weakened, withGateFiles, withReviews } from "./fixtures.js"
import { retype, testStack, typesOf } from "./harness.js"

import { Deployment, Registry } from "causalog"
import { libraryRegistry } from "@causalog/testing/store"

/** The findings of the core's `DeployRefused`, one line of prose each. */
const findingsOf = (error: unknown): ReadonlyArray<string> => {
	expect(error).toBeInstanceOf(Deployment.DeployRefused)
	return (error as Deployment.DeployRefused).findings.map(Deployment.describeFinding)
}

describe("Graph.gate", () => {
	it.effect("passes the model as reviewed, then plans nothing for an unchanged second deploy", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const stack = testStack()
				const program = Graph.Gate("LibraryGate", { model: library(), lock: files.lock, domains: { baseline: files.baseline } })
				const first = yield* stack.deploy(program)
				expect(first.actions).toEqual({ LibraryGate: "create" })
				expect(yield* stack.plan(program)).toEqual({ LibraryGate: "noop" })
				expect((yield* stack.deploy(program)).actions).toEqual({ LibraryGate: "noop" })
			})
		)
	)

	it.effect("fails on a weakened rule, naming it", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const stack = testStack()
				yield* stack.deploy(Graph.Gate("LibraryGate", { model: library(), lock: files.lock }))
				const error = yield* Effect.flip(stack.plan(Graph.Gate("LibraryGate", { model: library(Weakened), lock: files.lock })))
				expect(findingsOf(error)).toEqual([
					"rule lock: OneOpenLoanPerBook: source changed: was (open) => open <= 1; now (open) => open <= 2",
				])
			})
		)
	)

	it.effect("fails on a new cross-domain link, naming the baseline line to add", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(testStack().deploy(Graph.Gate("LibraryGate", { model: bare(withReviews), domains: { baseline: files.baseline } })))
				const [finding, ...rest] = findingsOf(error)
				expect(rest).toEqual([])
				expect(finding).toContain("domain lint: New cross-domain link")
				expect(finding).toContain("Reviews -> Catalog: BookReviewed.book -> BookAdded")
			})
		)
	)

	it.effect("fails on an incompatible registry change against the deployed registry", () =>
		Effect.gen(function* () {
			const stack = testStack()
			yield* stack.deploy(Graph.Gate("LibraryGate", { model: bare(revised) }))
			const error = yield* Effect.flip(stack.plan(Graph.Gate("LibraryGate", { model: bare(libraryRegistry) })))
			expect(findingsOf(error)).toEqual([
				"registry evolution: BookAdded is at payload revision 0, below the deployed 1; events written at revision 1 could no longer be decoded",
			])
			// A compatible change (a tag added) plans an update.
			const archived = Registry.define({
				...libraryBlocks,
				Archive: { BookArchived: { payload: {}, backlinks: { book: "BookAdded" }, oneFactPer: ["book"] } },
			}).revisePayload("BookAdded", {
				payload: S.Struct({ title: S.String, isbn: S.String, year: S.Number }),
				upcast: (old) => ({ ...old, year: 0 }),
			})
			expect(yield* stack.plan(Graph.Gate("LibraryGate", { model: bare(archived) }))).toEqual({ LibraryGate: "update" })
		})
	)

	it.effect("fails a deploy that would strand a recently seen device, and ignores an unlisted fingerprint (EV02)", () =>
		Effect.gen(function* () {
			// A device on the revised build (BookAdded at revision 1) was seen recently.
			const revisedBuild = Registry.fingerprint(revised)
			const onRevised = {
				fingerprint: revisedBuild,
				revisions: Object.fromEntries(Object.entries(Registry.describe(revised)).map(([tag, d]) => [tag, d.revision])),
			}
			const asked: Array<DateTime.Utc> = []
			const devices = (seen: ReadonlyArray<Deployment.SeenDeviceRegistry>, published: ReadonlyArray<string>) => ({
				recorded: (since: DateTime.Utc) => Effect.sync(() => (asked.push(since), seen)),
				published,
			})

			// The hub going back to revision 0 would strand it.
			const error = yield* Effect.flip(
				testStack().deploy(Graph.Gate("LibraryGate", { model: bare(libraryRegistry), devices: devices([onRevised], [revisedBuild]) }))
			)
			expect(findingsOf(error)).toEqual([
				`registry skew: a recently seen device on ${revisedBuild} writes BookAdded at revision 1; this registry reads up to 0`,
			])
			// "Recently" is the last 30 days by default.
			// Measured on the clock the gate read (the test's clock).
			const now = DateTime.toEpochMillis(yield* DateTime.now)
			const days = (now - DateTime.toEpochMillis(asked[0]!)) / (24 * 60 * 60 * 1000)
			expect(days).toBeGreaterThan(29.99)
			expect(days).toBeLessThan(30.01)

			// A tag the hub no longer has strands it too.
			const unknownTag = { fingerprint: "bciq-unpublished-or-not", revisions: { BookShelved: 0 } }
			const stranded = yield* Effect.flip(
				testStack().deploy(Graph.Gate("LibraryGate", { model: bare(revised), devices: devices([unknownTag], [unknownTag.fingerprint]) }))
			)
			expect(findingsOf(stranded)).toEqual([
				"registry skew: a recently seen device on bciq-unpublished-or-not writes BookShelved, which this registry does not have",
			])

			// The same devices on a fingerprint no manifest lists are ignored: a
			// modified client cannot block deploys.
			const passed = yield* testStack().deploy(
				Graph.Gate("LibraryGate", { model: bare(libraryRegistry), devices: devices([onRevised, unknownTag], []) })
			)
			expect(passed.actions).toEqual({ LibraryGate: "create" })

			// A hub that reads what the device writes passes.
			expect(
				(yield* testStack().deploy(Graph.Gate("LibraryGate", { model: bare(revised), devices: devices([onRevised], [revisedBuild]) }))).actions
			).toEqual({ LibraryGate: "create" })

			// The hub's ledger unreadable: the gate fails rather than pass blind, as a defect (a resource's props
			// carry no typed error), not as a DeployRefused, and the stack records no gate.
			const ledgerDown = testStack()
			const unreadable = yield* Effect.exit(
				ledgerDown.deploy(
					Graph.Gate("LibraryGate", {
						model: bare(revised),
						devices: { recorded: () => Effect.fail("connection refused"), published: [revisedBuild], seen: { within: "7 days" } },
					})
				)
			)
			expect(Exit.isFailure(unreadable)).toBe(true)
			const cause = Exit.isFailure(unreadable) ? unreadable.cause : Cause.empty
			expect(Cause.hasDies(cause)).toBe(true)
			expect(Cause.hasFails(cause)).toBe(false)
			expect(Cause.squash(cause)).toBe("connection refused")
			expect(typesOf(ledgerDown)).toEqual({})
		})
	)
})

describe("#364: names frozen into the stack state", () => {
	it.effect("#364: the gate is recorded in the stack state as Causalog.Gate", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const stack = testStack()
				yield* stack.deploy(Graph.Gate("LibraryGate", { model: library(), lock: files.lock, domains: { baseline: files.baseline } }))
				const resources = Object.values(stack.state()).flatMap((stages) =>
					Object.values(stages).flatMap((byId) => Object.entries(byId))
				)
				const types = resources.map(([, resource]) => resource.resourceType)
				expect(Object.fromEntries(resources.map(([id, resource]) => [id, resource.resourceType]))).toEqual({
					LibraryGate: "Causalog.Gate",
				})
				expect(types.filter((type) => type.startsWith("GraphEventStore."))).toEqual([])
			})
		)
	)
})

describe("state written under the old resource types", () => {
	it.effect("a deploy over a GraphEventStore.Gate row adopts it as Causalog.Gate, and still gates against its registry", () =>
		Effect.gen(function* () {
			const stack = testStack()
			yield* stack.deploy(Graph.Gate("LibraryGate", { model: bare(revised) }))
			retype(stack, "GraphEventStore.Gate")

			// The old-typed row keeps the deployed registry: an incompatible one is still refused against it.
			const error = yield* Effect.flip(stack.plan(Graph.Gate("LibraryGate", { model: bare(libraryRegistry) })))
			expect(findingsOf(error)).toEqual([
				"registry evolution: BookAdded is at payload revision 0, below the deployed 1; events written at revision 1 could no longer be decoded",
			])
			expect(typesOf(stack)).toEqual({ LibraryGate: "GraphEventStore.Gate" })

			// The same registry deploys as a noop, and the row is rewritten to the new type.
			expect((yield* stack.deploy(Graph.Gate("LibraryGate", { model: bare(revised) }))).actions).toEqual({ LibraryGate: "noop" })
			expect(typesOf(stack)).toEqual({ LibraryGate: "Causalog.Gate" })

			// After the rewrite the gate still compares against the same deployed registry.
			const again = yield* Effect.flip(stack.plan(Graph.Gate("LibraryGate", { model: bare(libraryRegistry) })))
			expect(findingsOf(again)).toEqual(findingsOf(error))
		})
	)
})

describe("#434: the core's gate behind the Resource", () => {
	it.effect("#434: the Alchemy gate fails a deploy with the core's tagged findings", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const weakened = yield* Effect.flip(testStack().deploy(Graph.Gate("LibraryGate", { model: library(Weakened), lock: files.lock })))
				expect(weakened).toBeInstanceOf(Deployment.DeployRefused)
				expect(weakened).toHaveProperty(["findings", 0], expect.objectContaining({ _tag: "RuleLockBroken", rule: "OneOpenLoanPerBook" }))

				const stack = testStack()
				yield* stack.deploy(Graph.Gate("LibraryGate", { model: bare(revised) }))
				const incompatible = yield* Effect.flip(stack.plan(Graph.Gate("LibraryGate", { model: bare(libraryRegistry) })))
				const expected = Registry.evolution(Registry.describe(revised), Registry.describe(libraryRegistry))[0]
				expect(expected).toBeDefined()
				expect(incompatible).toBeInstanceOf(Deployment.DeployRefused)
				expect(incompatible).toHaveProperty(
					["findings", 0],
					expect.objectContaining({ _tag: "RegistryIncompatible", incompatibility: expected })
				)
			})
		)
	)
})
