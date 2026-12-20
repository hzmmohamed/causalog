/**
 * The sound library of `fixture-rules.ts`, whose `verify` export requires a
 * query that is not in the model to be order-independent by construction
 * (#206): `Verify.model` fails on that line, with no counterexample.
 */
import { verify as sound } from "./fixture-rules.js"

export { library } from "./fixture-rules.js"

export const verify = { ...sound, require: { byConstruction: ["NoSuchQuery"] } }
