// The commands: https://hzmmohamed.github.io/causalog/guide/commands
import { Model } from "causalog"

import { events } from "./events.ts"

export const { Command, Requirement, Rule, Query, Filter, Id, refuse } = Model.kit(events)

/** A fact recorded from elsewhere: its input is the event's payload, and it appends that one event. */
export const ItemAdded = Command.record("ItemAdded", { offline: true })

// Next: a command that decides something is a `Command.make` with an `input`, the `requires` it checks (a
// `Requirement` over a query) and a `handle` that appends its events. Add it to `commands`.

export const commands = [ItemAdded] as const
