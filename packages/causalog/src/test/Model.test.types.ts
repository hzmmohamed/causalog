/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for MD01: a definition made from one domain's kit names only that
// domain's tags (its own and those it imports). Checked by `pnpm typecheck`.

import { Effect, Option, Schema as S } from "effect"
import { expectTypeOf } from "vitest"

import * as Actor from "../Actor.js"
import * as Model from "../Model.js"
import { libraryRegistry } from "./libraryFixture.js"
import { assetsKit, company, shippingKit } from "./modelFixtures.js"

// A query from the shipping kit selects shipping's tags and the one it imports.
const Scans = shippingKit.Query.make("Scans", {
	description: "The Scans query.",
	params: { issue: shippingKit.Id("DeviceIssued") },
	sources: ({ issue }) =>
		shippingKit.Filter.tag("PackageScanned").tracesTo(issue, { via: "deviceIssue" }),
	fold: (f) => f.count(),
})

// …but cannot name the assets domain's tag.
shippingKit.Query.make("Returns", {
	description: "The Returns query.",
	params: {},
	// @ts-expect-error -- "DeviceReturned" is the assets domain's, not shipping's
	sources: () => shippingKit.Filter.tag("DeviceReturned"),
	fold: (f) => f.count(),
})

// @ts-expect-error -- nor an id of it
shippingKit.Id("DeviceReturned")

// The assets kit cannot name shipping's tags either.
// @ts-expect-error -- "PackageScanned" is the shipping domain's
assetsKit.Filter.tag("PackageScanned")

// A command from a kit emits only that domain's tags.
assetsKit.Command.make("Scan", {
	description: "Scans a package.",
	offline: true,
	input: {},
	// @ts-expect-error -- "PackageScanned" is not an assets tag
	emits: ["PackageScanned"],
	handle: (_input, chain) => chain,
})

// A model takes queries of several domains over the registry holding them all.
const model = Model.make("Company", {
	events: company,
	commands: [],
	queries: [Scans],
	horizonOnly: ["DeviceReturned"],
})
const name: "Company" = model.name
const first: typeof Scans = model.queries[0]
void name
void first

Model.make("Company", {
	events: company,
	commands: [],
	queries: [],
	// @ts-expect-error -- a horizon-only tag must be in the registry
	horizonOnly: ["Unknown"],
})


// #538 (AU-2): one application actor type per model. Given `actor: Courier`, a command that reads another actor
// class does not compile; one that reads the model's class, or none, does, and the model keeps the class's type.
class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}
class Clerk extends Actor.Service<Clerk>()("Clerk", { app: S.Struct({ desk: S.Number }) }) {}

const library = Model.kit(libraryRegistry)
const byName = (app: Option.Option<{ readonly name: string }>) =>
	Option.match(app, { onNone: () => "unknown", onSome: ({ name }) => name })

const JoinAsCourier = library.Command.make("JoinAsCourier", {
	description: "Registers the courier running it.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	handle: (_input, chain) =>
		Effect.map(Courier.app, (app) =>
			chain.add("member", { tag: "MemberRegistered", payload: { name: byName(app) }, backlinks: {} })
		),
})
const JoinAsClerk = library.Command.make("JoinAsClerk", {
	description: "Registers the clerk running it, by desk.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	handle: (_input, chain) =>
		Effect.map(Clerk.app, (app) =>
			chain.add("member", {
				tag: "MemberRegistered",
				payload: { name: Option.match(app, { onNone: () => "no desk", onSome: ({ desk }) => `desk ${desk}` }) },
				backlinks: {},
			})
		),
})
const Plain = library.Command.make("Plain", {
	description: "Registers a member, reading no actor class.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	handle: (_input, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: "plain" }, backlinks: {} }),
})

const couriers = Model.make("Couriers", {
	events: libraryRegistry,
	commands: [JoinAsCourier, Plain],
	queries: [],
	actor: Courier,
})
expectTypeOf(couriers.actor).toEqualTypeOf<typeof Courier>()
expectTypeOf(Model.make("Plain", { events: libraryRegistry, commands: [Plain], queries: [] }).actor).toEqualTypeOf<undefined>()

Model.make("Mixed", {
	events: libraryRegistry,
	// @ts-expect-error -- JoinAsClerk reads Clerk, and the model's actor is Courier
	commands: [JoinAsCourier, JoinAsClerk],
	queries: [],
	actor: Courier,
})

// Without `actor`, nothing is checked: a model may hold commands of either class.
Model.make("Unchecked", { events: libraryRegistry, commands: [JoinAsCourier, JoinAsClerk], queries: [] })
type __E = typeof JoinAsClerk extends { execute: (...a: any) => Effect.Effect<any, any, infer R> } ? R : "no"
