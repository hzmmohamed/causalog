// Zooming in on a composite fact (`docs/architecture/api-ergonomics.md` §4.2–§4.3; AE13,
// `docs/architecture/required-backlinks.md` §5, tests 14–18): the company's `CourierOnboarded` comes to name the
// device, uniform and access id it is made of. The three are backlinks required of onboardings recorded from now
// on ("from-now") and absent on those recorded before; the command keeps its name and its input, finds the parts
// in its requirements' answers, and refuses until they are there. The stored onboardings keep their ids: the
// key-value store below is written by the example's model and reopened by the zoomed one.
import { Effect, Schema as S, Stream } from "effect"
import { EventStore, Filter as CoreFilter, Model, Registry } from "causalog"
import { Kv, ListenableKeyValueStore } from "@causalog/kv"
import { describe, expect, it } from "vitest"

import { company, CourierOnboarded as CoarseOnboarded, DepotOpened as CoarseDepot } from "../src/Company.ts"

import type { EventIdBrand } from "causalog"

const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])

/** The example's registry, restated (its fingerprint is checked below), and the three parts of an onboarding. */
const zoomed = Registry.define({
	Org: {
		DepotOpened: {
			payload: { name: S.String, city: S.String },
			oneFactPer: ["name"],
			description: "a depot's opening in a city",
		},
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name"],
			description: "a courier's onboarding at a depot",
		},
		DeviceReceived: { payload: { name: S.String, serial: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["serial"] },
		UniformIssued: { payload: { name: S.String, size: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["name", "depot"] },
		AccessIdIssued: { payload: { name: S.String, badge: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["badge"] },
	},
	Shipping: {
		PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"], description: "a package's registration by its reference" },
		PackageAssigned: {
			payload: {},
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
			oneFactPer: ["package", "courier"],
		},
		ShiftStarted: {
			payload: { day: S.String, everySeconds: S.Int },
			backlinks: { courier: "CourierOnboarded" },
			oneFactPer: ["courier", "day"],
			description: "a courier's shift starting on a day, scanning every so many seconds",
		},
		PackageScanned: {
			payload: { at: S.String, by: S.String },
			backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
			oneFactPer: ["assignment", "shift", "at"],
		},
	},
	Cases: {
		CaseOpened: { payload: { reason: CaseReason }, backlinks: { about: "PackageScanned" }, oneFactPer: ["about", "reason"] },
		CaseResolved: { payload: { outcome: S.String }, backlinks: { case: "CaseOpened" }, oneFactPer: ["case"] },
	},
})
	.addBacklink("CourierOnboarded", { key: "device", target: "DeviceReceived", required: "from-now" })
	.addBacklink("CourierOnboarded", { key: "uniform", target: "UniformIssued", required: "from-now" })
	.addBacklink("CourierOnboarded", { key: "accessId", target: "AccessIdIssued", required: "from-now" })

const { Command, Query, Requirement, Filter, Id, refuse } = Model.kit(zoomed)

const params = { name: S.String, depot: Id("DepotOpened") }

export const DevicesReceived = Query.make("DevicesReceived", {
	description: "The devices a person received at a depot.",
	params,
	sources: ({ name, depot }) => Filter.tag("DeviceReceived").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((device) => device.id),
	bound: { events: 100 },
})
export const UniformsIssued = Query.make("UniformsIssued", {
	description: "The uniforms issued to a person at a depot.",
	params,
	sources: ({ name, depot }) => Filter.tag("UniformIssued").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((uniform) => uniform.id),
	bound: { events: 100 },
})
export const AccessIdsIssued = Query.make("AccessIdsIssued", {
	description: "The access ids issued to a person at a depot.",
	params,
	sources: ({ name, depot }) => Filter.tag("AccessIdIssued").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((accessId) => accessId.id),
	bound: { events: 100 },
})

const DeviceWasReceived = Requirement.make("DeviceWasReceived", {
	over: DevicesReceived,
	holds: (devices) => devices.length > 0,
	otherwise: refuse("DeviceNotReceived", "This person has not received a device yet."),
})
const UniformWasIssued = Requirement.make("UniformWasIssued", {
	over: UniformsIssued,
	holds: (uniforms) => uniforms.length > 0,
	otherwise: refuse("UniformNotIssued", "This person has not been issued a uniform yet."),
})
const AccessIdWasIssued = Requirement.make("AccessIdWasIssued", {
	over: AccessIdsIssued,
	holds: (accessIds) => accessIds.length > 0,
	otherwise: refuse("AccessIdNotIssued", "This person has not been issued an access id yet."),
})

/** The written command: the derived one's name and input, refused until the parts are there. */
export const CourierOnboarded = Command.make("CourierOnboarded", {
	description: "Records a courier's onboarding at a depot; refused until the device, uniform and access id are there.",
	offline: false,
	input: { name: S.String, depot: Id.existing("DepotOpened") },
	requires: (input) => [DeviceWasReceived.for(input), UniformWasIssued.for(input), AccessIdWasIssued.for(input)],
	emits: ["CourierOnboarded"],
	handle: (input, chain, { answers }) =>
		chain.add("courierOnboarded", {
			tag: "CourierOnboarded",
			payload: { name: input.name },
			backlinks: {
				depot: input.depot,
				device: answers.DeviceWasReceived.at(-1)!,
				uniform: answers.UniformWasIssued.at(-1)!,
				accessId: answers.AccessIdWasIssued.at(-1)!,
			},
		}),
})

const DeviceReceived = Command.record("DeviceReceived", { offline: true })
const UniformIssued = Command.record("UniformIssued", { offline: true })
const AccessIdIssued = Command.record("AccessIdIssued", { offline: true })

const succeeded = <A extends { readonly _tag: string }>(result: A) => {
	if (result._tag !== "Success") throw new Error(`expected Success, got ${JSON.stringify(result)}`)
	return (result as unknown as { readonly success: { readonly ids: Record<string, string> } }).success.ids
}

/** A store written by the example's model, then reopened by the zoomed one. */
const upgraded = () => {
	const store = ListenableKeyValueStore.memory()
	return {
		coarse: Kv.layer(company, { store }),
		zoomed: Kv.layer(zoomed, { store }),
	}
}

describe("zooming in on CourierOnboarded (AE13)", () => {
	it("keeps the tag and the ids of the onboardings stored before; the zoomed model reads them with { depot } only", async () => {
		const { coarse, zoomed: after } = upgraded()
		const ids = await Effect.runPromise(
			Effect.gen(function* () {
				const depot = succeeded(yield* CoarseDepot.execute({ name: "Cairo East", city: "Cairo" })).depotOpened!
				const amira = succeeded(
					yield* CoarseOnboarded.execute({ name: "Amira", depot: depot as EventIdBrand<"DepotOpened"> })
				).courierOnboarded!
				return { depot, amira }
			}).pipe(Effect.provide(coarse))
		)
		const read = await Effect.runPromise(
			Effect.gen(function* () {
				const store = yield* EventStore
				const onboarding = yield* store.getById(ids.amira as EventIdBrand<"CourierOnboarded">)
				const encoded = yield* store
					.query(CoreFilter.tag(zoomed, "CourierOnboarded"), { decode: false })
					.pipe(Effect.flatMap(Stream.runCollect))
				return { tag: onboarding.tag, id: onboarding.id, parents: onboarding.parents, revs: Array.from(encoded, (e) => e.rev) }
			}).pipe(Effect.provide(after))
		)
		expect(read).toEqual({ tag: "CourierOnboarded", id: ids.amira, parents: { depot: ids.depot }, revs: [0] })
	})

	it("adds three tags and three backlinks, and Registry.evolution reports nothing", () => {
		const added = Object.keys(zoomed.events).filter((tag) => !Object.hasOwn(company.events, tag))
		expect(added.sort()).toEqual(["AccessIdIssued", "DeviceReceived", "UniformIssued"])
		expect(Object.keys(zoomed.events.CourierOnboarded.backlinks).sort()).toEqual(["accessId", "depot", "device", "uniform"])
		expect(zoomed.events.CourierOnboarded.revision).toBe(3)
		// The restated tags are the example's: described alike, every one but the onboarding.
		const was = Registry.describe(company)
		const is = Registry.describe(zoomed)
		for (const tag of Object.keys(was).filter((tag) => tag !== "CourierOnboarded")) expect(is[tag]).toEqual(was[tag])
		expect(Registry.evolution(Registry.describe(company), Registry.describe(zoomed))).toEqual([])
	})

	it("keeps the command's name and its input, { name, depot }", () => {
		expect(CourierOnboarded.name).toBe(CoarseOnboarded.name)
		const fields = (schema: unknown) => Object.keys((schema as S.Struct<S.Struct.Fields>).fields).sort()
		expect(fields(CourierOnboarded.inputSchema)).toEqual(["depot", "name"])
		expect(fields(CourierOnboarded.inputSchema)).toEqual(fields(CoarseOnboarded.inputSchema))
	})

	it("refuses an onboarding without its parts, with the three refusals at once", async () => {
		const { zoomed: after } = upgraded()
		const failure = await Effect.runPromise(
			Effect.gen(function* () {
				const depot = succeeded(
					yield* Command.record("DepotOpened", { offline: true }).execute({ name: "Cairo East", city: "Cairo" })
				).depotOpened! as EventIdBrand<"DepotOpened">
				return yield* CourierOnboarded.execute({ name: "Amira", depot })
			}).pipe(Effect.provide(after))
		)
		expect(failure._tag).toBe("Failure")
		const error = (failure as unknown as { readonly failure: { readonly _tag: string; readonly violations: ReadonlyArray<{ readonly errorTypeName: string }> } }).failure
		expect(error._tag).toBe("RequirementFailed")
		expect(error.violations.map((v) => v.errorTypeName)).toEqual(["DeviceNotReceived", "UniformNotIssued", "AccessIdNotIssued"])
	})

	it("backlinks a new onboarding's three parts, found in its requirements' answers, at the new rev", async () => {
		const { zoomed: after } = upgraded()
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const depot = succeeded(
					yield* Command.record("DepotOpened", { offline: true }).execute({ name: "Cairo East", city: "Cairo" })
				).depotOpened! as EventIdBrand<"DepotOpened">
				const device = succeeded(yield* DeviceReceived.execute({ name: "Amira", serial: "D-1", depot })).deviceReceived!
				const uniform = succeeded(yield* UniformIssued.execute({ name: "Amira", size: "M", depot })).uniformIssued!
				const accessId = succeeded(yield* AccessIdIssued.execute({ name: "Amira", badge: "B-7", depot })).accessIdIssued!
				const onboarding = succeeded(yield* CourierOnboarded.execute({ name: "Amira", depot })).courierOnboarded!
				const store = yield* EventStore
				const read = yield* store.getById(onboarding as EventIdBrand<"CourierOnboarded">)
				const encoded = yield* store
					.query(CoreFilter.tag(zoomed, "CourierOnboarded"), { decode: false })
					.pipe(Effect.flatMap(Stream.runCollect))
				return { parents: read.parents, expected: { depot, device, uniform, accessId }, revs: Array.from(encoded, (e) => e.rev) }
			}).pipe(Effect.provide(after))
		)
		expect(result.parents).toEqual(result.expected)
		expect(result.revs).toEqual([3])
	})
})
