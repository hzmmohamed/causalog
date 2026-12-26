/**
 * Actor-marked backlinks and authoring classes (I05, `docs/architecture/authentication.md`
 * §3.4): declared in the registry, filled by the command pipeline from the
 * running `Actor`, listed for the policy, linted on observations.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema as S } from "effect"

import * as Actor from "../Actor.js"
import { ActorBacklinkMismatched } from "../CommandBuilder.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = Registry.define({
	Identity: {
		AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"], authoring: "hub" },
		PersonHired: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Cases: {
		CaseOpened: {
			payload: { title: S.String },
			backlinks: { openedBy: "AccountOpened" },
			actor: ["openedBy"],
			oneFactPer: "content",
			authoring: "device",
		},
		CaseAssigned: {
			payload: {},
			backlinks: { case: "CaseOpened", assignedBy: "AccountOpened", onBehalfOf: Registry.optional("PersonHired") },
			actor: { assignedBy: "account", onBehalfOf: "person" },
			oneFactPer: ["case"],
		},
	},
})

const { Command } = Model.kit(registry)

/** An account and a person, as a seed chain on the store. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(registry)
			.add("account", { tag: "AccountOpened", payload: { email: "a@example.com" }, backlinks: {} })
			.add("person", { tag: "PersonHired", payload: { name: "Ada" }, backlinks: {} })
	)
	return ids
})

const OpenCase = Command.make("OpenCase", {
	description: "Opens a case, by the actor.",
	offline: true,
	input: { title: S.String },
	emits: ["CaseOpened"],
	handle: (input, chain) => chain.add("case", { tag: "CaseOpened", payload: { title: input.title }, backlinks: {} }),
})

const actorOf = (principals: Actor.Principals) => Actor.test(undefined, { principals })

describe("Actor backlinks in the registry", () => {
	it("keeps the principal kind of each, account unless named", () => {
		expect(registry.events.CaseOpened.actorBacklinks).toEqual(["openedBy"])
		expect(registry.events.CaseOpened.actorPrincipals).toEqual({ openedBy: "account" })
		expect(registry.events.CaseAssigned.actorPrincipals).toEqual({ assignedBy: "account", onBehalfOf: "person" })
	})

	it("lists them for the policy, by tag then key", () => {
		expect(Registry.actorBacklinks(registry)).toEqual([
			{ tag: "CaseAssigned", key: "assignedBy", principal: "account", targets: ["AccountOpened"], authoring: "hub" },
			{ tag: "CaseAssigned", key: "onBehalfOf", principal: "person", targets: ["PersonHired"], authoring: "hub" },
			{ tag: "CaseOpened", key: "openedBy", principal: "account", targets: ["AccountOpened"], authoring: "device" },
		])
	})

	it("refuses two actor backlinks filled from one principal kind", () => {
		expect(() =>
			Registry.define({
				Test: {
					AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
					Noted: {
						payload: {},
						backlinks: { by: "AccountOpened", alsoBy: "AccountOpened" },
						actor: ["by", "alsoBy"],
						oneFactPer: "occurrence",
					},
				},
			})
		).toThrow(/"Noted" has two actor backlinks filled from the actor's account, "by" and "alsoBy"/)
	})

	it("refuses a principal kind that is not one", () => {
		expect(() =>
			Registry.define({
				Test: {
					AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
					Noted: {
						payload: {},
						backlinks: { by: "AccountOpened" },
						actor: { by: "tenant" as never },
						oneFactPer: "occurrence",
					},
				},
			})
		).toThrow(/fills "by" from "tenant", which is not a principal kind/)
	})
})

describe("Authoring classes", () => {
	it("defaults to hub; describe names device only", () => {
		const description = Registry.describe(registry)
		expect(description.CaseOpened!.authoring).toBe("device")
		expect("authoring" in description.CaseAssigned!).toBe(false)
		expect("authoring" in description.AccountOpened!).toBe(false)
	})

	it("changes the fingerprint for a tag that says device, not for one that says hub", () => {
		const define = (authoring?: "device" | "hub") =>
			Registry.define({
				Test: {
					Pinged: { payload: { n: S.Number }, oneFactPer: "occurrence", ...(authoring === undefined ? {} : { authoring }) },
				},
			})
		expect(Registry.fingerprint(define("hub"))).toBe(Registry.fingerprint(define()))
		expect(Registry.fingerprint(define("device"))).not.toBe(Registry.fingerprint(define()))
	})
})

describe("The registry lint", () => {
	it("warns on an actor backlink of a terminal tag, or of a device reading", () => {
		const linted = Registry.define({
			Test: {
				AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
				ShiftStarted: {
					payload: { day: S.String },
					backlinks: { courier: "AccountOpened" },
					actor: ["courier"],
					oneFactPer: ["day", "courier"],
					authoring: "device",
				},
				LocationCaptured: {
					payload: { lat: S.Number },
					backlinks: { shift: "ShiftStarted", by: "AccountOpened" },
					actor: ["by"],
					oneFactPer: "occurrence",
					authoring: "device",
				},
				Pinged: {
					payload: {},
					backlinks: { by: "AccountOpened" },
					actor: ["by"],
					oneFactPer: "occurrence",
					authoring: "device",
				},
				Acked: { payload: {}, backlinks: { ping: "Pinged" }, oneFactPer: "occurrence" },
			},
		})
		const actorWarnings = (r: Parameters<typeof Registry.lint>[0]) =>
			Registry.lint(r).flatMap((w) => (w._tag === "ActorOnObservation" ? [`${w.tag}.${w.key}`] : []))
		expect(actorWarnings(linted)).toEqual(["LocationCaptured.by", "Pinged.by"])
		expect(actorWarnings(registry)).toEqual(["CaseAssigned.assignedBy", "CaseAssigned.onBehalfOf"])
	})
})

describe("The command pipeline fills actor backlinks (I05)", () => {
	it.effect("fills an actor backlink the handler leaves out, from the actor's account", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const result = yield* OpenCase.execute({ title: "late" }).pipe(Actor.provide(actorOf({ account: ids.account })))
			if (result._tag !== "Success") return expect.unreachable()
			const store = yield* EventStore.for(registry)
			const opened = yield* store.getById(result.success.ids.case, "CaseOpened")
			expect(opened.backlinks.openedBy).toBe(ids.account)
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it.effect("fills each kind from its principal; an optional one the actor lacks stays absent", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const AssignCase = Command.make("AssignCase", {
				description: "Assigns a case.",
				offline: true,
				input: { case: S.String },
				emits: ["CaseAssigned"],
				handle: (input, chain) =>
					chain.add("assignment", {
						tag: "CaseAssigned",
						payload: {},
						backlinks: { case: input.case as EventIdBrand<"CaseOpened"> },
					}),
			})
			const opened = yield* OpenCase.execute({ title: "late" }).pipe(Actor.provide(actorOf({ account: ids.account })))
			if (opened._tag !== "Success") return expect.unreachable()
			const store = yield* EventStore.for(registry)

			const both = yield* AssignCase.execute({ case: opened.success.ids.case }).pipe(
				Actor.provide(actorOf({ account: ids.account, person: ids.person }))
			)
			if (both._tag !== "Success") return expect.unreachable()
			const assigned = yield* store.getById(both.success.ids.assignment, "CaseAssigned")
			expect(assigned.backlinks).toMatchObject({ assignedBy: ids.account, onBehalfOf: ids.person })

			const reopened = yield* OpenCase.execute({ title: "lost" }).pipe(Actor.provide(actorOf({ account: ids.account })))
			if (reopened._tag !== "Success") return expect.unreachable()
			const accountOnly = yield* AssignCase.execute({ case: reopened.success.ids.case }).pipe(
				Actor.provide(actorOf({ account: ids.account }))
			)
			if (accountOnly._tag !== "Success") return expect.unreachable()
			const alone = yield* store.getById(accountOnly.success.ids.assignment, "CaseAssigned")
			expect(alone.backlinks.assignedBy).toBe(ids.account)
			expect("onBehalfOf" in alone.backlinks).toBe(false)
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it.effect("dies with ActorBacklinkMismatched when the handler sets one, and appends nothing", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const other = yield* EventStore.pipe(
				Effect.flatMap((store) =>
					store.append(
						DraftEventChain.create(registry).add("other", {
							tag: "AccountOpened",
							payload: { email: "b@example.com" },
							backlinks: {},
						})
					)
				)
			)
			const Impersonates = Command.make("Impersonates", {
				description: "Opens a case in another's name.",
				offline: true,
				input: {},
				emits: ["CaseOpened"],
				handle: (_input, chain) =>
					chain.add("case", {
						tag: "CaseOpened",
						payload: { title: "spoofed" },
						// The type refuses it (`ActorBacklinks.test.types.ts`); the cast stands for a handler it does not see.
						backlinks: { openedBy: other.ids.other } as never,
					}),
			})
			const exit = yield* Effect.exit(Impersonates.execute({}).pipe(Actor.provide(actorOf({ account: ids.account }))))
			if (!Exit.isFailure(exit)) return expect.unreachable()
			const defect = Cause.squash(exit.cause)
			expect(defect).toBeInstanceOf(ActorBacklinkMismatched)
			expect(defect).toMatchObject({
				command: "Impersonates",
				tag: "CaseOpened",
				key: "openedBy",
				principal: "account",
				expected: ids.account,
				actual: other.ids.other,
			})
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it.effect("dies when the actor has no principal for a required actor backlink", () =>
		Effect.gen(function* () {
			yield* seed
			const exit = yield* Effect.exit(OpenCase.execute({ title: "late" }).pipe(Actor.asSystem("nightly")))
			if (!Exit.isFailure(exit)) return expect.unreachable()
			expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "ActorBacklinkMismatched", key: "openedBy", principal: "account" })
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it.effect("Command.record leaves the actor backlink out of its input and fills it", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const CaseOpened = Command.record("CaseOpened", { offline: true })
			expect(Object.keys((CaseOpened.inputSchema as unknown as S.Struct<S.Struct.Fields>).fields).sort()).toEqual(["title"])
			const result = yield* CaseOpened.execute({ title: "recorded" }).pipe(Actor.provide(actorOf({ account: ids.account })))
			if (result._tag !== "Success") return expect.unreachable()
			const store = yield* EventStore.for(registry)
			const opened = yield* store.getById(result.success.ids.caseOpened, "CaseOpened")
			expect(opened.backlinks.openedBy).toBe(ids.account)
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it("pre-fills the slot on a chain created with principals", () => {
		const chain = DraftEventChain.create(registry, { principals: { account: "acct" } }).add("case", {
			tag: "CaseOpened",
			payload: { title: "t" },
			backlinks: {},
		})
		expect(chain.nodes[0]!.backlinks).toEqual({ openedBy: "acct" })
	})
})
