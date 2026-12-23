// The model's Api: https://hzmmohamed.github.io/causalog/guide/serve
import { Api } from "@causalog/api"

import { commands } from "./commands.ts"
import { App } from "./model.ts"
import { queries } from "./queries.ts"

/** What a client may reach, by value: nothing the model holds is exposed unless it is listed here. */
export const AppApi = Api.make(App, { expose: { commands, queries } })
