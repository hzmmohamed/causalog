/**
 * A command derived from a fact (AE06, DR-67): `Command.record(tag, { offline })`
 * is named by the tag, takes the event's payload fields and backlinks in one
 * flat record (a required backlink an `Id.existing` of its tag, a union one an
 * id of any member, an optional one an optional field), and appends that one
 * event under the tag in camel case.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, SchemaAST } from "effect"

import { recordDescription } from "../Command.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"
import * as Requirement from "../Requirement.js"
import { eventIdFields } from "../StoreSchemas.js"

export const depots = Registry.define({
	Org: {
		DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
		HubOpened: { payload: { name: S.String }, oneFactPer: ["name"], description: "A hub's opening." },
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: {
				depot: "DepotOpened",
				base: ["DepotOpened", "HubOpened"],
				trainedAt: Registry.optional("HubOpened"),
			},
			oneFactPer: ["name"],
			description: "a courier's onboarding at a depot",
		},
	},
})

const { Command, Query, Filter, Id, Requirement: Requirements } = Model.kit(depots)

export const DepotOpened = Command.record("DepotOpened", { offline: true })
export const HubOpened = Command.record("HubOpened", { offline: true })
export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })

const Couriers = Query.make("Couriers", {
	description: "A depot's couriers.",
	params: { depot: Id("DepotOpened") },
	sources: ({ depot }) => Filter.tag("CourierOnboarded").tracesTo(depot, { via: "depot" }),
	fold: (f) => f.count(),
})

const RoomForACourier = Requirements.make("RoomForACourier", {
	over: Couriers,
	holds: (couriers) => couriers < 1,
	otherwise: Requirement.refuse("DepotFull", "The depot has its courier."),
})

/** One depot, one hub. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(depots)
			.add("depot", { tag: "DepotOpened", payload: { name: "Cairo East", city: "Cairo" }, backlinks: {} })
			.add("hub", { tag: "HubOpened", payload: { name: "Giza" }, backlinks: {} })
	)
	return namedIds
})

const fieldsOf = (schema: S.Top) =>
	Object.fromEntries(
		Object.entries((schema as unknown as S.Struct<S.Struct.Fields>).fields).map(([key, field]) => [
			key,
			{ optional: SchemaAST.isOptional(field.ast), identifier: SchemaAST.resolve(field.ast)?.identifier },
		])
	)

describe("Command.record(tag, { offline }) (AE06)", () => {
	it("is a command named by the tag that emits only the tag", () => {
		expect(CourierOnboarded.name).toBe("CourierOnboarded")
		expect(CourierOnboarded.emits).toEqual(["CourierOnboarded"])
		expect(CourierOnboarded.metadata.offline).toBe(true)
		expect(CourierOnboarded.requirementErrors).toEqual([])
	})

	it("derives its input: the payload fields, a required, a union and an optional backlink, flat", () => {
		expect(fieldsOf(CourierOnboarded.inputSchema)).toEqual({
			name: { optional: false, identifier: undefined },
			depot: { optional: false, identifier: "ExistsInStore(DepotOpened)" },
			base: { optional: false, identifier: "ExistsInStore(DepotOpened | HubOpened)" },
			trainedAt: { optional: true, identifier: "ExistsInStore(HubOpened)" },
		})
		// Footprint probing and the explorer fill a union field with an id of its first member.
		expect(eventIdFields(CourierOnboarded.inputSchema)).toEqual([
			["depot", "DepotOpened"],
			["base", "DepotOpened"],
			["trainedAt", "HubOpened"],
		])
	})

	it("describes itself from the event's description, or the tag in words when the event has none", () => {
		expect(SchemaAST.resolveDescription(CourierOnboarded.inputSchema.ast)).toBe(
			"Records a courier's onboarding at a depot."
		)
		expect(SchemaAST.resolveDescription(HubOpened.inputSchema.ast)).toBe("Records a hub's opening.")
		expect(SchemaAST.resolveDescription(DepotOpened.inputSchema.ast)).toBe("Records a depot opened.")
		expect(recordDescription("OrderPlaced", "OrderPlaced")).toBe("Records an order placed.")
		expect(recordDescription("CourierOnboarded", "A courier's onboarding.")).toBe("Records a courier's onboarding.")
		expect(recordDescription("SlaBreached", "SLA breach of a route")).toBe("Records SLA breach of a route.")
		const described = Command.record("DepotOpened", { offline: false, description: "Opens a depot." })
		expect(SchemaAST.resolveDescription(described.inputSchema.ast)).toBe("Opens a depot.")
	})

	it.effect("appends the one event under the tag in camel case, its payload and backlinks from the input", () =>
		Effect.gen(function* () {
			const { depot, hub } = yield* seed
			const first = yield* CourierOnboarded.execute({ name: "Ada", depot, base: hub })
			if (first._tag !== "Success") return expect.unreachable(String(first))
			const ada = first.success.namedIds.courierOnboarded
			const stored = yield* (yield* EventStore).getById(ada)
			expect(stored.tag).toBe("CourierOnboarded")
			expect(stored.payload).toEqual({ name: "Ada" })
			expect(stored.parents).toEqual({ depot, base: hub })

			// The union takes either member; the optional backlink, when given, is appended.
			const second = yield* CourierOnboarded.execute({ name: "Bo", depot, base: depot, trainedAt: hub })
			if (second._tag !== "Success") return expect.unreachable(String(second))
			const bo = yield* (yield* EventStore).getById(second.success.namedIds.courierOnboarded)
			expect(bo.parents).toEqual({ depot, base: depot, trainedAt: hub })
		}).pipe(Effect.provide(Memory.layer(depots)))
	)

	it.effect("refuses an id the store does not hold, or of a tag the backlink does not name", () =>
		Effect.gen(function* () {
			const { depot, hub } = yield* seed
			const wrongTag = yield* CourierOnboarded.execute({ name: "Ada", depot: hub, base: hub })
			expect(wrongTag._tag === "Failure" ? wrongTag.failure._tag : wrongTag._tag).toBe("SchemaError")
			const missing = yield* CourierOnboarded.execute({ name: "Ada", depot, base: "bafyreinotanevent" })
			expect(missing._tag === "Failure" ? missing.failure._tag : missing._tag).toBe("SchemaError")
		}).pipe(Effect.provide(Memory.layer(depots)))
	)

	it.effect("with requires over its own input, refuses under the requirement's error", () =>
		Effect.gen(function* () {
			const { depot, hub } = yield* seed
			const OneCourier = Command.record("CourierOnboarded", {
				offline: false,
				requires: (input) => [RoomForACourier.for({ depot: input.depot })],
			})
			expect(OneCourier.requirementErrors).toEqual([
				{ errorTypeName: "DepotFull", defaultMessage: "The depot has its courier." },
			])
			const first = yield* OneCourier.execute({ name: "Ada", depot, base: hub })
			expect(first._tag).toBe("Success")
			const second = yield* OneCourier.execute({ name: "Bo", depot, base: hub })
			expect(second._tag === "Failure" ? second.failure : undefined).toMatchObject({
				_tag: "RequirementFailed",
				requirementName: "RoomForACourier",
				errorTypeName: "DepotFull",
			})
		}).pipe(Effect.provide(Memory.layer(depots)))
	)
})
