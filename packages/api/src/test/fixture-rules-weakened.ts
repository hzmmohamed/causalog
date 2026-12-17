/**
 * The library of `fixture-rules.ts` with its shelf rule weakened (#206): a
 * book with one open loan can be loaned again, so `OneOpenLoanPerBook` breaks.
 */
import { withShelfRule } from "./fixture-rules.js"

export { verify } from "./fixture-rules.js"

export const library = withShelfRule(1)
