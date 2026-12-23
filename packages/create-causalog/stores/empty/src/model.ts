// The model, and what `Verify.model` checks: https://hzmmohamed.github.io/causalog/guide/verify
import { Model } from "causalog"

import { commands } from "./commands.ts"
import { events } from "./events.ts"
import { queries } from "./queries.ts"

// Next: a `Rule.always` that holds over every event of a tag, in `rules`: `Verify.model` then searches the
// commands for a sequence that breaks it.
export const App = Model.make("App", { events, commands, queries, rules: [] })

/** What `Verify.model` runs with: the small budget, one seed. */
export const verifyOptions = { budget: "small", seed: 1 } as const
