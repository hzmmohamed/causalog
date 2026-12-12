/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for AE06 (`Command.record(tag, { offline })`): the derived
// input, the event's name in the result, the refusals `requires` adds, and the
// tags a record refuses. Checked by `pnpm typecheck`.

import { CommandRegistry } from "../CommandRegistry.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { CourierOnboarded, depots } from "./CommandRecord.test.js"

import type { ErrorsOf, InputOf } from "../CommandRegistry.js"
import type { CommandDefinition } from "../CommandBuilder.js"
import type { EventIdBrand } from "../GraphNode.js"

const { Command, Query, Filter, Id, Requirement: Requirements } = Model.kit(depots)

const commands = new CommandRegistry(depots).add(CourierOnboarded)

// The input: the payload's fields, a required backlink's id, a union's id of either member, an optional backlink.
export const input: {
	readonly name: string
	readonly depot: EventIdBrand<"DepotOpened">
	readonly base: EventIdBrand<"DepotOpened"> | EventIdBrand<"HubOpened">
	readonly trainedAt?: EventIdBrand<"HubOpened">
} = null as unknown as InputOf<typeof commands, "CourierOnboarded">
export const hubBase: InputOf<typeof commands, "CourierOnboarded">["base"] = null as unknown as EventIdBrand<"HubOpened">
// @ts-expect-error -- the depot is required
export const noDepot: InputOf<typeof commands, "CourierOnboarded"> = { name: "Ada", base: null as unknown as EventIdBrand<"HubOpened"> }

// Named by the tag; the event it appends is named by the tag in camel case; it refuses nothing.
export const named: CommandDefinition<
	typeof depots,
	any,
	{ readonly courierOnboarded: "CourierOnboarded" },
	undefined,
	never,
	"CourierOnboarded",
	"CourierOnboarded",
	never
> = CourierOnboarded
export const none: never = null as unknown as ErrorsOf<typeof commands, "CourierOnboarded">

// `requires` takes the record's own input; its refusals join the command's type.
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
const OneCourier = Command.record("CourierOnboarded", {
	offline: false,
	requires: (input) => [RoomForACourier.for({ depot: input.depot })],
})
export const refusals: "DepotFull" = null as unknown as ErrorsOf<
	CommandRegistry<typeof depots, { readonly CourierOnboarded: typeof OneCourier }>,
	"CourierOnboarded"
>
Command.record("CourierOnboarded", {
	offline: false,
	// @ts-expect-error -- a field the input does not have
	requires: (input) => [RoomForACourier.for({ depot: input.hub })],
})

// @ts-expect-error -- a tag the registry does not hold
Command.record("DepotClosed", { offline: true })
// @ts-expect-error -- `offline` is required, as for any command
Command.record("DepotOpened", {})
