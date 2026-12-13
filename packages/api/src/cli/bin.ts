#!/usr/bin/env node
// The `causalog` bin: `main` on the process's arguments, its answer the exit code.
import { Effect } from "effect"

import { layerNode, main } from "./Cli.js"

process.exitCode = await Effect.runPromise(main(process.argv.slice(2)).pipe(Effect.provide(layerNode)))
