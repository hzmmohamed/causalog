/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for a backlink required of new events and absent on old ones (AE13,
// `docs/architecture/required-backlinks.md` §5, tests 2–4): writers must supply a `"from-now"` key, readers find
// it optional, and it takes no `migrate`. Checked by `pnpm typecheck`.

import { Effect, Option, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"

import type { InputOf } from "../CommandRegistry.js"
import type { StoredEventSingle } from "../Event.js"
import type {
	ReadOptionalBacklinkKeys,
	ReadRequiredBacklinkKeys,
	RequiredFromNow,
	WriteOptionalBacklinkKeys,
	WriteRequiredBacklinkKeys,
} from "../EventRegistry.js"
import type { EventIdBrand } from "../GraphNode.js"

const company = Registry.define({
	Org: {
		DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
		DeviceReceived: { payload: { serial: S.String }, oneFactPer: ["serial"] },
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened", mentor: Registry.optional("DepotOpened") },
			oneFactPer: ["name"],
		},
	},
})

const zoomed = company.addBacklink("CourierOnboarded", { key: "device", target: "DeviceReceived", required: "from-now" })

// The marker, and the key sets of each side.
export const device: RequiredFromNow<"DeviceReceived"> = zoomed.events.CourierOnboarded.backlinks.device
type Backlinks = typeof zoomed.events.CourierOnboarded.backlinks
export const writeRequired: "depot" | "device" = null as unknown as WriteRequiredBacklinkKeys<Backlinks>
export const writeOptional: "mentor" = null as unknown as WriteOptionalBacklinkKeys<Backlinks>
export const readRequired: "depot" = null as unknown as ReadRequiredBacklinkKeys<Backlinks>
export const readOptional: "mentor" | "device" = null as unknown as ReadOptionalBacklinkKeys<Backlinks>

// Test 2: a migrate with "from-now" does not compile (no overload takes both; the boolean one, tried last,
// names `required`).
company.addBacklink("CourierOnboarded", {
	key: "device",
	target: "DeviceReceived",
	// @ts-expect-error a "from-now" backlink takes no migrate: old events lack it
	required: "from-now",
	migrate: () => Effect.succeed(Option.none()),
})
// The other forms still need theirs.
// @ts-expect-error `required: true` needs a migrate
company.addBacklink("CourierOnboarded", { key: "device", target: "DeviceReceived", required: true })

// Test 3: a writer's chain without the key does not compile; with it, it does.
const parts = DraftEventChain.create(zoomed)
	.add("depot", { tag: "DepotOpened", payload: { name: "north" }, backlinks: {} })
	.add("device", { tag: "DeviceReceived", payload: { serial: "d-1" }, backlinks: {} })
parts.add("courier", (ctx) => ({
	tag: "CourierOnboarded",
	payload: { name: "Ada" },
	backlinks: { depot: ctx.refs.depot, device: ctx.refs.device },
}))
// @ts-expect-error `device` is required of writers
parts.add("courier", (ctx) => ({
	tag: "CourierOnboarded",
	payload: { name: "Ada" },
	backlinks: { depot: ctx.refs.depot },
}))
// @ts-expect-error `device` names a DeviceReceived, not a DepotOpened
parts.add("courier", (ctx) => ({
	tag: "CourierOnboarded",
	payload: { name: "Ada" },
	backlinks: { depot: ctx.refs.depot, device: ctx.refs.depot },
}))

// A reader's `backlinks.device` is optional: an old event lacks it.
declare const read: StoredEventSingle<typeof zoomed, "CourierOnboarded">
export const readDevice: EventIdBrand<"DeviceReceived"> | undefined = read.backlinks.device
// @ts-expect-error not always there
export const alwaysThere: EventIdBrand<"DeviceReceived"> = read.backlinks.device
export const readDepot: EventIdBrand<"DepotOpened"> = read.backlinks.depot

// Test 4: `Command.record` of the tag requires the key in its input.
const { Command } = Model.kit(zoomed)
export const Onboard = Command.record("CourierOnboarded", { offline: true })
type OnboardInput = InputOf<{ readonly Onboard: typeof Onboard }, "Onboard">
export const withDevice: OnboardInput = {
	name: "Ada",
	depot: null as unknown as EventIdBrand<"DepotOpened">,
	device: null as unknown as EventIdBrand<"DeviceReceived">,
}
// @ts-expect-error the input requires `device`
export const withoutDevice: OnboardInput = { name: "Ada", depot: null as unknown as EventIdBrand<"DepotOpened"> }
