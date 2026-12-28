/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Registry.define` (AE02; `docs/architecture/api-ergonomics/probes.ts`, P1): each
// `@ts-expect-error` is a mistake the literal refuses at compile time, and each assignment a type it infers.
// Checked by `pnpm typecheck`.

import { Effect, Option, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import type { EmittableTag, OptionalBacklink, AnyRegistry, RequiredFromNow } from "../EventRegistry.js"
import type { EventId } from "../GraphNode.js"
import * as Model from "../Model.js"
import { define, optional } from "../RegistryDefine.js"

// @ts-expect-error `oneFactPer` is required: an event without it does not compile
define({ Org: { DepotOpened: { payload: { name: S.String } } } })
// @ts-expect-error `payload` is required, `{}` for none
define({ Org: { DepotOpened: { oneFactPer: "occurrence" } } })
// @ts-expect-error a `oneFactPer` key that names neither a payload field nor a backlink
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: ["nmae"] } } })
// @ts-expect-error "content" needs an actor backlink (the chain's `seal()` throws at run time)
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: "content" } } })
// @ts-expect-error so does "content-per-run"
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: "content-per-run" } } })
// @ts-expect-error a backlink to a tag no domain defines
define({ Org: { CourierOnboarded: { payload: {}, backlinks: { depot: "DepotOpend" }, oneFactPer: "occurrence" } } })
define({
	// @ts-expect-error a union member no domain defines
	Org: { DepotOpened: { payload: {}, oneFactPer: "occurrence" }, CourierOnboarded: { payload: {}, backlinks: { base: ["DepotOpened", "Hub"] }, oneFactPer: "occurrence" } },
})
// @ts-expect-error an optional backlink to a tag no domain defines
define({ Org: { CourierOnboarded: { payload: {}, backlinks: { mentor: optional("Mentor") }, oneFactPer: "occurrence" } } })
// @ts-expect-error an actor that is not one of the event's backlinks
define({ Org: { DepotOpened: { payload: {}, actor: ["openedBy"], oneFactPer: "occurrence" } } })
define({
	// @ts-expect-error a tag defined in two domains
	Org: { DepotOpened: { payload: {}, oneFactPer: "occurrence" } },
	// @ts-expect-error (both definitions are refused)
	Shipping: { DepotOpened: { payload: {}, oneFactPer: "occurrence" } },
})
// @ts-expect-error a payload field that is not a schema
define({ Org: { DepotOpened: { payload: { name: "text" }, oneFactPer: ["name"] } } })

// "content" with an actor backlink is allowed, a key may name a backlink, and a backlink may cross domains.
export const company = define({
	Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
	Org: {
		DepotOpened: {
			payload: { name: S.String },
			backlinks: { openedBy: "AccountOpened" },
			actor: ["openedBy"],
			oneFactPer: "content",
		},
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened", mentor: optional("AccountOpened"), base: ["DepotOpened", "AccountOpened"] },
			oneFactPer: ["name", "depot"],
		},
	},
})

// It is a sealed registry, typed per tag: domain, payload and backlinks.
export const sealed: AnyRegistry = company
export const domain: "Org" = company.events.CourierOnboarded.domain
export const depot: "DepotOpened" = company.events.CourierOnboarded.backlinks.depot
export const mentor: OptionalBacklink<"AccountOpened"> = company.events.CourierOnboarded.backlinks.mentor
export const base: Array<"DepotOpened" | "AccountOpened"> = company.events.CourierOnboarded.backlinks.base
export const name: string = S.decodeUnknownSync(company.events.CourierOnboarded.payload)({ name: "Amira" }).name

// Chains and the kit take it unchanged.
DraftEventChain.make(company).add("depot", { tag: "DepotOpened", payload: { name: "Cairo" }, backlinks: {} as never })
DraftEventChain.make(company)
	// @ts-expect-error a payload field the tag does not have
	.add("depot", { tag: "AccountOpened", payload: { mail: "a@b" }, backlinks: {} })
const { Filter } = Model.kit(company)
Filter.tag("CourierOnboarded").tracesTo(null as unknown as EventId<"DepotOpened">, { via: "depot" })
// @ts-expect-error the role paths are typed by the registry (AE03)
Filter.tag("CourierOnboarded").tracesTo(null as unknown as EventId<"DepotOpened">, { via: "dpot" })

// Evolution, typed by the finished registry.
const evolved = company
	.revisePayload("AccountOpened", {
		payload: { email: S.String, verified: S.Boolean },
		upcast: (old) => ({ ...old, verified: false }),
	})
	.addBacklink("CourierOnboarded", { invitedBy: optional("AccountOpened") }, {
		migrate: () => Effect.succeed(Option.none()),
	})
	.deprecate("DepotOpened", { reason: "renamed", supersededBy: ["CourierOnboarded"] })
export const verified: boolean = S.decodeUnknownSync(evolved.events.AccountOpened.currentPayload)({ email: "", verified: true })
	.verified
export const emittable: "AccountOpened" | "CourierOnboarded" = null as unknown as EmittableTag<typeof evolved>
// @ts-expect-error a tag the registry does not hold
company.deprecate("DepotClosed", { reason: "" })
// @ts-expect-error a backlink to a tag the registry does not hold
company.addBacklink("DepotOpened", { hub: optional("HubOpened") }, { migrate: () => Effect.succeed(Option.none()) })
// @ts-expect-error `upcast` must give the new shape
company.revisePayload("AccountOpened", { payload: { email: S.String, verified: S.Boolean }, upcast: (old) => old })

// #505: the evolution methods take define's shapes.
// A payload is plain fields; a struct in their place does not compile.
// @ts-expect-error a payload is plain fields, as define takes them, not S.Struct({ … })
company.revisePayload("AccountOpened", { payload: S.Struct({ email: S.String }), upcast: (old) => old })
// A backlink added from now on: one key, a required target, no migrate.
export const fromNow = company.addBacklink("CourierOnboarded", { trainer: "AccountOpened" }, { requiredFrom: "now" })
export const trainer: RequiredFromNow<"AccountOpened"> = fromNow.events.CourierOnboarded.backlinks.trainer
// @ts-expect-error a backlink required from now cannot be optional
company.addBacklink("CourierOnboarded", { trainer: optional("AccountOpened") }, { requiredFrom: "now" })
// A required backlink's migrate answers the id; an optional one's an Option.
export const required = company.addBacklink("CourierOnboarded", { invitedBy: "AccountOpened" }, {
	migrate: () => Effect.succeed(null as unknown as EventId<"AccountOpened">),
})
export const invitedBy: "AccountOpened" = required.events.CourierOnboarded.backlinks.invitedBy
export const union = company.addBacklink("CourierOnboarded", { anyOf: ["AccountOpened", "DepotOpened"] }, {
	migrate: (event) => Effect.succeed(event.backlinks.depot),
})
export const anyOf: readonly ["AccountOpened", "DepotOpened"] = union.events.CourierOnboarded.backlinks.anyOf
// @ts-expect-error an optional backlink's migrate answers an Option
company.addBacklink("CourierOnboarded", { invitedBy: optional("AccountOpened") }, {
	migrate: (event) => Effect.succeed(event.backlinks.depot),
})
company.addBacklink("CourierOnboarded", { invitedBy: "AccountOpened" }, {
	// @ts-expect-error a required backlink's migrate answers an id of its target
	migrate: (event) => Effect.succeed(event.backlinks.depot),
})
// @ts-expect-error one backlink a call
company.addBacklink("CourierOnboarded", { invitedBy: "AccountOpened", hub: "DepotOpened" }, { requiredFrom: "now" })
// @ts-expect-error the options are { requiredFrom: "now" } or { migrate }
company.addBacklink("CourierOnboarded", { invitedBy: "AccountOpened" })
// @ts-expect-error the old shape, { key, target, … }, is gone: here it reads as two backlinks, "key" and "target"
company.addBacklink("CourierOnboarded", { key: "invitedBy", target: "AccountOpened" }, { requiredFrom: "now" })
// The same backlink written as define writes it, with the same options, compiles.
company.addBacklink("CourierOnboarded", { invitedBy: "AccountOpened" }, { requiredFrom: "now" })
// @ts-expect-error requiredFrom takes "now" only
company.addBacklink("CourierOnboarded", { trainer: "AccountOpened" }, { requiredFrom: 1 })

// @ts-expect-error a supersededBy tag the registry does not hold
company.deprecate("DepotOpened", { reason: "", supersededBy: ["HubOpened"] })
// @ts-expect-error there is no `.seal()` to call
company.seal()
