/**
 * @causalog/api/cli: the `causalog` command-line tool (U03), as a module:
 * `main(args)` answers the exit code, `layerNode` is what it needs on Node.
 * Its own entry so that `@causalog/api` does not load `effect/cli`.
 *
 * @module
 */
export { layerNode, main, urlFromOutputs, type MainOptions } from "./cli/Cli.js"
