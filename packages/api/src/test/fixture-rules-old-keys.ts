/**
 * The sound library of `fixture-rules.ts`, whose `verify` export still has the
 * keys `Verify.model` took before #372, and some it never took, at the top level, in a query's options and in the lock's (#456):
 * `Verify.model` would ignore them, so `causalog inspect --verify` refuses the
 * module and names each key.
 */
import { verify as sound } from "./fixture-rules.js"

export { library } from "./fixture-rules.js"

export const verify = {
	setup: sound.setup,
	commands: { depth: 3, staleness: 1 },
	replicas: { count: 3, budget: 100, seed: 5 },
	walks: { count: 8, seed: 1 },
	search: { budget: 100 },
	storeLaws: { histories: 6, seed: 2 },
	queries: { OpenLoans: { footprints: () => [] } },
	lock: { paht: "verify.lock" },
	shrink: true,
}
