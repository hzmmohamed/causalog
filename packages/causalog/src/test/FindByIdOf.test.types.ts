/** @effect-diagnostics floatingEffect:skip-file */
/**
 * Type tests: `findByIdOf` keeps the registry of the `getById` it is given, so a store author building an
 * `EventStoreShape<Reg>` gets typed events back. Checked by `pnpm typecheck`, not run.
 */
import { Effect, Option, Schema as S } from "effect"

import * as Registry from "../Registry.js"
import { findByIdOf } from "../EventStore.js"

import type { EventStoreShape } from "../EventStore.js"

const registry = Registry.define({
	Test: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
	},
})

declare const shape: EventStoreShape<typeof registry>

const findById = findByIdOf(shape.getById)
// The shape's own member and the one built from its `getById` are the same type.
export const same: EventStoreShape<typeof registry>["findById"] = findById

Effect.map(findById("id", "BookAdded"), (found) => {
	const title: string | undefined = Option.getOrUndefined(Option.map(found, (event) => event.payload.title))
	return title
})
// @ts-expect-error a tag the registry does not declare
findById("id", "NoSuchTag")
