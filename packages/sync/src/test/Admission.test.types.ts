/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Admission.make`'s `relations` (#433, SY-8): typed from the registry's literal, a missing or an
// extra relation is a type error, and each relation's anchor is the id of the tag its `at` backlink names. Checked by
// `pnpm typecheck`.

import { Effect, Schema as S } from "effect"

import * as Registry from "../../../causalog/src/Registry.js"
import * as Admission from "../hub/Admission.js"

import type * as Actor from "../../../causalog/src/Actor.js"
import type { EventIdBrand } from "../../../causalog/src/GraphNode.js"
import type { SealedEventRegistry } from "../../../causalog/src/EventRegistry.js"

/**
 * Two device tags: Scan declares `isTheCourier` at its `shift` (a ShiftStarted), Ping `ownsDevice` at its `device`
 * (a DeviceAdded).
 */
const couriers = Registry.define({
	Fleet: {
		DeviceAdded: { payload: { serial: S.String }, oneFactPer: ["serial"] },
		ShiftStarted: { payload: { day: S.String }, oneFactPer: ["day"] },
		Scan: {
			payload: {},
			backlinks: { shift: "ShiftStarted" },
			oneFactPer: "occurrence",
			authoring: { device: { relation: "isTheCourier", at: "shift" } },
		},
		Ping: {
			payload: {},
			backlinks: { device: "DeviceAdded" },
			oneFactPer: "occurrence",
			authoring: { device: { relation: "ownsDevice", at: "device" } },
		},
	},
})

const holds = () => Effect.succeed(true)
const standing = () => Effect.succeed(Admission.everything)

// Every declared relation, and nothing else: it compiles.
Admission.make(couriers, { relations: { isTheCourier: holds, ownsDevice: holds }, standing })

// The anchor is the id of the tag the `at` backlink names.
Admission.make(couriers, {
	relations: {
		isTheCourier: (_actor, anchor: EventIdBrand<"ShiftStarted">) => Effect.succeed(anchor.length > 0),
		ownsDevice: (_actor, anchor: EventIdBrand<"DeviceAdded">) => Effect.succeed(anchor.length > 0),
	},
	standing,
})

// Unannotated, the anchor is inferred as that id: assigning it to a ShiftStarted's id compiles.
Admission.make(couriers, {
	relations: {
		isTheCourier: (_actor, anchor) => {
			const shift: EventIdBrand<"ShiftStarted"> = anchor
			return Effect.succeed(shift.length > 0)
		},
		ownsDevice: holds,
	},
	standing,
})

// A missing relation:`ownsDevice` is declared by Ping and not given.
// @ts-expect-error relations lacks ownsDevice, which the registry declares
Admission.make(couriers, { relations: { isTheCourier: holds }, standing })

// No relations at all, for a registry that declares two.
// @ts-expect-error relations is required: the registry declares isTheCourier and ownsDevice
Admission.make(couriers, { standing })

// An extra relation: `nope` is declared by no tag.
// @ts-expect-error nope is not a write relation the registry declares
Admission.make(couriers, { relations: { isTheCourier: holds, ownsDevice: holds, nope: holds }, standing })

// A misspelt relation: the literal `isTheCourrier` is not `isTheCourier`.
// @ts-expect-error isTheCourrier is not a write relation the registry declares
Admission.make(couriers, { relations: { isTheCourrier: holds, ownsDevice: holds }, standing })

// The wrong anchor: isTheCourier's anchor is a ShiftStarted's id, not a DeviceAdded's.
Admission.make(couriers, {
	relations: {
		// @ts-expect-error the anchor of isTheCourier is an EventIdBrand<"ShiftStarted">
		isTheCourier: (_actor, anchor: EventIdBrand<"DeviceAdded">) => Effect.succeed(anchor.length > 0),
		ownsDevice: holds,
	},
	standing,
})

// An application's actor, given explicitly. Alone, it is not a registry type, so the form that would lose the
// registry's typing (the registry's type parameter falling back to its default) does not compile.
// @ts-expect-error Actor.Value is not a SealedEventRegistry: the registry's type parameter comes first
Admission.make<Actor.Value>(couriers, { relations: { isTheCourier: holds, ownsDevice: holds }, standing })

// After the registry's type, the actor keeps the registry's typing: an undeclared relation is still refused.
Admission.make<typeof couriers, Actor.Value>(couriers, {
	relations: { isTheCourier: holds, ownsDevice: holds },
	standing,
})
Admission.make<typeof couriers, Actor.Value>(couriers, {
	// @ts-expect-error nope is not a write relation the registry declares, with the actor given
	relations: { isTheCourier: holds, ownsDevice: holds, nope: holds },
	standing,
})

// Inferred from `standing`'s annotation, the actor keeps it too.
type Courier = Actor.Value<{ readonly courierId: string }>
const courierStanding = (_actor: Courier) => Effect.succeed(Admission.everything)
const courierAdmission: Admission.Admission<Courier> = Admission.make(couriers, {
	relations: { isTheCourier: holds, ownsDevice: holds },
	standing: courierStanding,
})
Admission.make(couriers, {
	// @ts-expect-error nope is not a write relation the registry declares, with the actor inferred from standing
	relations: { isTheCourier: holds, ownsDevice: holds, nope: holds },
	standing: courierStanding,
})

// A registry that declares no write relation takes none.
const plain = Registry.define({ Notes: { NoteAdded: { payload: { text: S.String }, oneFactPer: "occurrence" } } })
Admission.make(plain, { standing })
// @ts-expect-error the registry declares no write relation
Admission.make(plain, { relations: { nope: holds }, standing })

// A registry typed without its literal takes any names: only the run-time check knows them.
declare const sealed: SealedEventRegistry
void courierAdmission
Admission.make(sealed, { relations: { anything: holds }, standing })
