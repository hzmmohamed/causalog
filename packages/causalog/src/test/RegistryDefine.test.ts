/**
 * `Registry.define` (AE02, DR-65, DR-66): the registry as one literal grouped
 * by domain. It builds the registry the internal `.add` chain builds (the same
 * fingerprint, the same identity modes, so the same ids), refuses a backlink
 * cycle and a payload field that shares a backlink's name when it runs, and
 * carries evolution as methods on its result. The mistakes the type refuses
 * are in `RegistryDefine.test.types.ts`.
 */
import { Effect, Option, Schema as S } from "effect"
import { describe, expect, it } from "vitest"

import { PersonalCommitmentSchema } from "../EventHash.js"
import { EventRegistry, type AnyRegistry } from "../EventRegistry.js"
import * as Registry from "../Registry.js"
import * as Access from "../access/Access.js"
import * as Fixtures from "./registryEvolutionFixtures.js"

const noMigrate = () => Effect.succeed(Option.none())
/** A registry's definitions with the bookkeeping fields (`agree`, `deprecation`) its per-tag type leaves out. */
const read = (registry: AnyRegistry) => registry.events

// The shipping company of `examples/company/src/Company.ts`, both ways: the chain as the example wrote it before
// `Registry.define` (the internal builder `define` adds through, exported by no entry point since PR102), and the
// literal it is written as now.
const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])
const chained = () =>
	new EventRegistry()
		.add("DepotOpened", {
			identity: { key: ["name"] },
			domain: "Org",
			payload: S.Struct({ name: S.String, city: S.String }),
			backlinks: {},
		})
		.add("CourierOnboarded", {
			identity: { key: ["name"] },
			domain: "Org",
			payload: S.Struct({ name: S.String }),
			backlinks: { depot: "DepotOpened" },
		})
		.add("PackageRegistered", {
			identity: { key: ["ref"] },
			domain: "Shipping",
			payload: S.Struct({ ref: S.String }),
			backlinks: {},
		})
		.add("PackageAssigned", {
			identity: { key: ["package", "courier"] },
			domain: "Shipping",
			payload: S.Struct({}),
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
		})
		.add("ShiftStarted", {
			identity: { key: ["courier", "day"] },
			domain: "Shipping",
			payload: S.Struct({ day: S.String, everySeconds: S.Int }),
			backlinks: { courier: "CourierOnboarded" },
		})
		.add("PackageScanned", {
			identity: { key: ["assignment", "shift", "at"] },
			domain: "Shipping",
			payload: S.Struct({ at: S.String, by: S.String }),
			backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
		})
		.add("CaseOpened", {
			identity: { key: ["about", "reason"] },
			domain: "Cases",
			payload: S.Struct({ reason: CaseReason }),
			backlinks: { about: "PackageScanned" },
		})
		.add("CaseResolved", {
			identity: { key: ["case"] },
			domain: "Cases",
			payload: S.Struct({ outcome: S.String }),
			backlinks: { case: "CaseOpened" },
		})

const defined = () =>
	Registry.define({
		// Cases first: `define` adds parents first whatever the literal's order.
		Cases: {
			CaseResolved: { payload: { outcome: S.String }, backlinks: { case: "CaseOpened" }, oneFactPer: ["case"] },
			CaseOpened: { payload: { reason: CaseReason }, backlinks: { about: "PackageScanned" }, oneFactPer: ["about", "reason"] },
		},
		Org: {
			DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
			CourierOnboarded: { payload: { name: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["name"] },
		},
		Shipping: {
			PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
			PackageAssigned: {
				payload: {},
				backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
				oneFactPer: ["package", "courier"],
			},
			ShiftStarted: { payload: { day: S.String, everySeconds: S.Int }, backlinks: { courier: "CourierOnboarded" }, oneFactPer: ["courier", "day"] },
			PackageScanned: {
				payload: { at: S.String, by: S.String },
				backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
				oneFactPer: ["assignment", "shift", "at"],
			},
		},
	})

/** The chain's fingerprint, which `examples/company/test/registry.test.ts` pins for the example's own registry. */
const companyFingerprint = "bciqjnpxvcsoiecbk77m3nqghux5o6rpkluqebrxjy2kdos7c6oquhca"

describe("Registry.define", () => {
	it("builds the example company's registry as the chain built it: the same fingerprint, domains and identity modes", () => {
		const today = chained()
		const next = defined()
		expect(Registry.fingerprint(next)).toBe(Registry.fingerprint(today))
		expect(Registry.fingerprint(today)).toBe(companyFingerprint)
		for (const tag of Object.keys(today.events) as Array<keyof typeof today.events>) {
			expect(next.events[tag].identity).toEqual(today.events[tag].identity)
			expect(next.events[tag].domain).toBe(today.events[tag].domain)
			expect(next.events[tag].backlinks).toEqual(today.events[tag].backlinks)
			expect(Object.keys(next.events[tag].currentPayload.fields)).toEqual(Object.keys(today.events[tag].currentPayload.fields))
		}
	})

	it("records each tag's domain, and its description (the tag by default)", () => {
		const registry = Registry.define({
			Org: {
				DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
				DepotClosed: {
					description: "a depot closes for good",
					payload: {},
					backlinks: { depot: "DepotOpened" },
					oneFactPer: ["depot"],
				},
			},
		})
		expect(registry.events.DepotOpened.domain).toBe("Org")
		expect(registry.events.DepotOpened.description).toBe("DepotOpened")
		expect(registry.events.DepotClosed.description).toBe("a depot closes for good")
		expect(registry.events.DepotOpened.revision).toBe(0)
	})

	it("maps oneFactPer onto the identity modes", () => {
		const registry = Registry.define({
			Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
			Counts: {
				Counted: { payload: { count: S.Number }, oneFactPer: "occurrence" },
				Noted: { payload: { text: S.String }, backlinks: { by: "AccountOpened" }, actor: ["by"], oneFactPer: "content" },
				Rode: {
					payload: { name: PersonalCommitmentSchema },
					backlinks: { by: "AccountOpened" },
					actor: ["by"],
					oneFactPer: "content-per-run",
				},
			},
		})
		expect(registry.events.AccountOpened.identity).toEqual({ key: ["email"] })
		expect(registry.events.Counted.identity).toBe("occurrence")
		// An occurrence tag's payload declares `$nonce`, as with the chain.
		expect(Object.keys(registry.events.Counted.currentPayload.fields)).toContain("$nonce")
		expect(registry.events.Noted.identity).toBe("content")
		expect(registry.events.Noted.actorBacklinks).toEqual(["by"])
		expect(registry.events.Rode.identity).toBe("content-per-run")
	})

	it("takes optional backlinks and unions", () => {
		const registry = Registry.define({
			Org: {
				DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
				HubOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
				CourierOnboarded: {
					payload: { name: S.String },
					backlinks: {
						base: ["DepotOpened", "HubOpened"],
						hub: Registry.optional("HubOpened"),
						transferFrom: Registry.optional(["DepotOpened", "HubOpened"]),
					},
					oneFactPer: ["name"],
				},
			},
		})
		expect(Registry.describe(registry).CourierOnboarded!.backlinks).toEqual({
			base: { targets: ["DepotOpened", "HubOpened"], union: true, required: true },
			hub: { targets: ["HubOpened"], union: false, required: false },
			transferFrom: { targets: ["DepotOpened", "HubOpened"], union: true, required: false },
		})
	})

	it("refuses a backlink cycle, naming it", () => {
		expect(() =>
			Registry.define({
				Org: {
					A: { payload: {}, backlinks: { b: "B" }, oneFactPer: "occurrence" },
					B: { payload: {}, backlinks: { c: "C" }, oneFactPer: "occurrence" },
					C: { payload: {}, backlinks: { a: "A" }, oneFactPer: "occurrence" },
				},
			})
		).toThrow("Registry.define: backlink cycle A → B → C → A")
		expect(() => Registry.define({ Org: { A: { payload: {}, backlinks: { self: "A" }, oneFactPer: "occurrence" } } })).toThrow(
			"Registry.define: backlink cycle A → A"
		)
	})

	it("refuses a tag whose payload field and backlink share a name (DR-67)", () => {
		expect(() =>
			Registry.define({
				Org: {
					DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
					CourierOnboarded: { payload: { depot: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["depot"] },
				},
			})
		).toThrow(`Registry.define: "CourierOnboarded" has a payload field and a backlink both named "depot"`)
	})

	it("refuses a tag defined in two domains, and a backlink to no tag, when the type is bypassed", () => {
		const twice: any = { Org: { A: { payload: {}, oneFactPer: "occurrence" } }, Other: { A: { payload: {}, oneFactPer: "occurrence" } } }
		expect(() => Registry.define(twice)).toThrow(`Registry.define: "A" is defined in "Org" and in "Other"`)
		const dangling: any = { Org: { A: { payload: {}, backlinks: { b: "B" }, oneFactPer: "occurrence" } } }
		expect(() => Registry.define(dangling)).toThrow(`Registry.define: "A" backlinks "B", which no domain defines`)
	})

	it("refuses a personal field under plain content", () => {
		expect(() =>
			Registry.define({
				Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
				Rides: {
					RiderRegistered: {
						payload: { name: PersonalCommitmentSchema },
						backlinks: { by: "AccountOpened" },
						actor: ["by"],
						oneFactPer: "content",
					},
				},
			})
		).toThrow(/"RiderRegistered" has a personal field/)
	})

	it("returns a frozen, sealed registry with no seal or add", () => {
		const registry = defined() as unknown as Record<string, unknown>
		expect(Object.isFrozen(registry)).toBe(true)
		expect(Object.isFrozen(registry.events)).toBe(true)
		expect(registry.seal).toBeUndefined()
		expect(registry.add).toBeUndefined()
	})

	describe("evolution on the result", () => {
		it("revises a payload, adds a backlink, deprecates, and leaves the registry it was called on as it was", () => {
			const base = defined()
			const evolved = base
				.revisePayload("PackageRegistered", {
					payload: { ref: S.String, weight: S.Number },
					upcast: (old) => ({ ...old, weight: 0 }),
				})
				.addBacklink("PackageRegistered", { depot: Registry.optional("DepotOpened") }, { migrate: noMigrate })
				.agree("PackageAssigned", (path, same) => [same(path.courier, path.courier)])
				.deprecate("DepotOpened", { reason: "depots became hubs" })
			expect(evolved.events.PackageRegistered.revision).toBe(1)
			expect(Registry.describe(evolved).PackageRegistered!.backlinks.depot).toEqual({
				targets: ["DepotOpened"],
				union: false,
				required: false,
			})
			expect(read(evolved).PackageAssigned!.agree).toHaveLength(1)
			expect(read(evolved).DepotOpened!.deprecation).toEqual({ reason: "depots became hubs", supersededBy: [] })
			expect(Registry.incompatibilities(Registry.describe(base), Registry.describe(evolved))).toEqual([])
			expect(base.events.PackageRegistered.revision).toBe(0)
			expect(read(base).DepotOpened!.deprecation).toBeUndefined()
		})

		it("adds a backlink to a tag `define` happened to add later, and refuses one that closes a cycle", () => {
			// PackageRegistered and DepotOpened are both roots: either may come first in the built order.
			const base = defined()
			expect(() => base.addBacklink("DepotOpened", { first: Registry.optional("PackageRegistered") }, { migrate: noMigrate })).not.toThrow()
			expect(() => base.addBacklink("PackageRegistered", { first: Registry.optional("DepotOpened") }, { migrate: noMigrate })).not.toThrow()
			expect(() => base.addBacklink("DepotOpened", { back: Registry.optional("CourierOnboarded") }, { migrate: noMigrate })).toThrow(
				`"DepotOpened" cannot backlink to "CourierOnboarded": backlink cycle DepotOpened → CourierOnboarded → DepotOpened`
			)
		})
	})
})

/** The message `define` throws with, or `undefined` when it builds. */
const refusalOf = (define: () => unknown): string | undefined => {
	try {
		define()
		return undefined
	} catch (error) {
		expect(error).toBeInstanceOf(Error)
		expect(error).not.toBeInstanceOf(TypeError)
		return (error as Error).message
	}
}

describe("#251: the Secret guard", () => {
	it("#251: a registry whose payload holds a Secret does not build", () => {
		const flat = refusalOf(() =>
			Registry.define({
				Identity: {
					TokenIssued: { payload: { token: Access.Secret }, oneFactPer: "occurrence" },
				},
			})
		)
		expect(flat).toBeTypeOf("string")
		expect(flat).toMatch(/^Registry\.define: /)
		expect(flat).toContain('"TokenIssued"')
		expect(flat).toMatch(/\btoken\b/)

		const nested = refusalOf(() =>
			Registry.define({
				Identity: {
					LinkShared: { payload: { link: S.Struct({ key: Access.Secret }) }, oneFactPer: "occurrence" },
				},
			})
		)
		expect(nested).toBeTypeOf("string")
		expect(nested).toMatch(/^Registry\.define: /)
		expect(nested).toContain('"LinkShared"')
		expect(nested).toContain("link.key")
	})

	it("#251: a Redacted payload field is refused like a Secret", () => {
		const refused = refusalOf(() =>
			Registry.define({
				Identity: { PasswordSet: { payload: { password: S.Redacted(S.String) }, oneFactPer: "occurrence" } },
			})
		)
		expect(refused).toBeTypeOf("string")
		expect(refused).toMatch(/^Registry\.define: /)
		expect(refused).toContain('"PasswordSet"')
		expect(refused).toMatch(/\bpassword\b/)

		// The control: the same event with a plain field builds.
		expect(
			refusalOf(() => Registry.define({ Identity: { PasswordSet: { payload: { note: S.String }, oneFactPer: "occurrence" } } }))
		).toBeUndefined()
	})
})

// ============================================================================
// #505 (RG-2): the evolution methods take `define`'s shapes
// ============================================================================

/** A `migrate` these tests never run: they read the description and the fingerprint. */
const unread = () => Effect.die("not run: the test reads the description")

/** A registry's evolution methods as untyped code calls them, past the type. */
interface Untyped {
	readonly revisePayload: (tag: string, options: unknown) => unknown
	readonly addBacklink: (tag: string, backlinks: unknown, options?: unknown) => unknown
}
const untyped = (registry: unknown) => registry as Untyped

/** The `Registry.RegistryInvalid` `run` throws (failing the test when it throws nothing, or something else). */
const invalidOf = (run: () => unknown): Registry.RegistryInvalid => {
	try {
		run()
	} catch (error) {
		expect(error).toBeInstanceOf(Registry.RegistryInvalid)
		return error as Registry.RegistryInvalid
	}
	throw new Error("expected Registry.RegistryInvalid, and nothing was thrown")
}

describe("#505: evolution in define's shapes", () => {
	it("#505: revisePayload takes plain fields, as define does", () => {
		// The literals are main's, from the same revisions written with S.Struct: the shape moves no fingerprint.
		const revised = defined().revisePayload("PackageRegistered", { payload: { ref: S.String, weight: S.Number }, upcast: (old) => ({ ...old, weight: 0 }) })
		expect(revised.events.PackageRegistered.revision).toBe(1)
		expect(S.decodeUnknownSync(revised.events.PackageRegistered.payload)({ ref: "p-1" })).toEqual({ ref: "p-1", weight: 0 })
		expect(Registry.fingerprint(revised)).toBe("bciqkvj7reup2xrhjpmqlgl7ysxrw6wyypr7y5dgoq6qll2vfa4zqyjy")

		// A nested field.
		const nested = Fixtures.base.revisePayload("NoteWritten", { payload: { text: S.String, meta: S.Struct({ lang: S.String }) }, upcast: (old) => ({ ...old, meta: { lang: "en" } }) })
		expect(Registry.fingerprint(nested)).toBe("bciqiofw2hjdaendcpzp6o7mututqw6wvb5vtehjaelnk4wosq4zn3ty")

		// From untyped code, the old shape is refused, naming the tag.
		const refused = invalidOf(() =>
			untyped(defined()).revisePayload("PackageRegistered", {
				payload: S.Struct({ ref: S.String, weight: S.Number }),
				upcast: (old: object) => ({ ...old, weight: 0 }),
			})
		)
		expect(refused.message).toContain("PackageRegistered")
		expect(refused.message).toContain("plain fields")
	})

	it("#505: addBacklink takes the backlink as define writes it, and requiredFrom or migrate as options", () => {
		// The literals are main's, from the same backlinks written { key, target, required }: the shape moves no fingerprint.
		const fromNow = defined().addBacklink("PackageScanned", { depot: "DepotOpened" }, { requiredFrom: "now" })
		const scanned = Registry.describe(fromNow).PackageScanned!
		expect(scanned.revision).toBe(1)
		expect(scanned.backlinks["depot"]).toEqual({ targets: ["DepotOpened"], union: false, required: true, requiredFrom: 1 })
		expect(Registry.fingerprint(fromNow)).toBe("bciqkcgxzbgzf6t72firgyoi6ikxkixqpb7asebopx2yre4tfz77ltyi")

		const optional = defined().addBacklink("PackageRegistered", { depot: Registry.optional("DepotOpened") }, { migrate: unread })
		expect(Registry.describe(optional).PackageRegistered!.backlinks["depot"]).toEqual({ targets: ["DepotOpened"], union: false, required: false })
		expect(Registry.fingerprint(optional)).toBe("bciqfmsro2rqo66zjxgzd6gpv6edoisdpjmlpwycuq6vputixe4u6y7y")

		const required = defined().addBacklink("PackageRegistered", { depot: "DepotOpened" }, { migrate: unread })
		expect(Registry.describe(required).PackageRegistered!.backlinks["depot"]).toEqual({ targets: ["DepotOpened"], union: false, required: true })
		expect(Registry.fingerprint(required)).toBe("bciqdimainwdzgcbtgim2n76ponrdjhwoekcyk4c664rsqisbu5jxily")

		// The same three forms on the evolution fixtures' base: NoteWritten gains route.
		const routeFromNow = Fixtures.base.addBacklink("NoteWritten", { route: "RouteAdded" }, { requiredFrom: "now" })
		expect(Registry.fingerprint(routeFromNow)).toBe("bciqodr5rhbuy2xqoljwjyuh4csmwa2i7rb3pjzy2mzrfyqhcte6n5zi")
		const routeOptional = Fixtures.base.addBacklink("NoteWritten", { route: Registry.optional("RouteAdded") }, { migrate: unread })
		expect(Registry.fingerprint(routeOptional)).toBe("bciqm4pk3eoqvtnuze2rraaugpqe7tycagu5m2pnxg6jic5ryefaeq4y")
		const routeRequired = Fixtures.base.addBacklink("NoteWritten", { route: "RouteAdded" }, { migrate: unread })
		expect(Registry.fingerprint(routeRequired)).toBe("bciqihrk2hkjujojsv74fu4j62kqsrcke4lv4an2liuo6uinytaze5kq")

		// From untyped code, the old shape is refused, and so are two backlinks in one call.
		const oldShape = invalidOf(() =>
			untyped(defined()).addBacklink("PackageRegistered", { key: "depot", target: "DepotOpened", migrate: unread })
		)
		expect(oldShape.message).toContain("PackageRegistered")
		const twoKeys = invalidOf(() =>
			untyped(defined()).addBacklink("PackageRegistered", { depot: "DepotOpened", courier: "CourierOnboarded" }, { migrate: unread })
		)
		expect(twoKeys.message).toContain("PackageRegistered")
	})
})

describe("#505: a revision's nested field decodes", () => {
	it("a nested field of a revised payload decodes, and a broken one is refused", () => {
		const nested = Fixtures.base.revisePayload("NoteWritten", {
			payload: { text: S.String, meta: S.Struct({ lang: S.String }) },
			upcast: (old) => ({ ...old, meta: { lang: "en" } }),
		})
		const decode = S.decodeUnknownSync(nested.events.NoteWritten.payload)
		// A stored revision-0 payload, through upcast; one of the new shape, as it is.
		expect(decode({ text: "a" })).toEqual({ text: "a", meta: { lang: "en" } })
		expect(decode({ text: "b", meta: { lang: "fr" } })).toEqual({ text: "b", meta: { lang: "fr" } })
		// A writer's payload is checked against the nested struct.
		const write = S.decodeUnknownSync(nested.events.NoteWritten.currentPayload)
		expect(write({ text: "c", meta: { lang: "de" } })).toEqual({ text: "c", meta: { lang: "de" } })
		expect(() => write({ text: "c", meta: { lang: 1 } })).toThrow()
		expect(() => write({ text: "c", meta: "de" })).toThrow()
		expect(() => decode({ text: "c", meta: { lang: 1 } })).toThrow()
	})
})
