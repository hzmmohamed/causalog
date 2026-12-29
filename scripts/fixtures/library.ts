/**
 * The guide's model, as an example in a comment imports it: `import { library, LoansOfBook } from "./library.js"`.
 * `scripts/api-members.ts` resolves `./library.js` here when it type-checks a block (no other relative import
 * resolves). It re-exports what the numbered guide builds in `examples/getting-started/src`: the registry
 * (`library`), the kit's definitions (`Command`, `Query`, `Filter`, `Id`, …), the commands, the queries and the
 * model (`Library`).
 */
export * from "../../examples/getting-started/src/events.ts";
export * from "../../examples/getting-started/src/commands.ts";
export * from "../../examples/getting-started/src/queries.ts";
export * from "../../examples/getting-started/src/model.ts";
