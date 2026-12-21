/**
 * Access: the seam authorization plugs into. A
 * {@link Policy} decides, at command time, whether a {@link Subject} may run a
 * command; the relations, permissions and the reference evaluator are the
 * A-todos (0.4, `docs/architecture/authorization.md`). Today the library
 * ships only the policy's type and {@link allowAll}, and nothing enforces a
 * policy, so the root entry does not export this module: it is exported again
 * when the pipeline reads a policy (A05).
 *
 * Beside it, the vocabulary of what events may hold (authentication.md
 * §3.2): `Digest`, a keyed digest, and `Secret`, a live secret that
 * `Registry.define` refuses in any payload.
 *
 * @module
 */
import type { Subject } from "./Subject.js"

export { Digest, type Subject } from "./Subject.js"
export { Secret } from "./Secret.js"

/** What a policy is asked: which command, run by whom. */
export interface Request<Attributes = unknown> {
	readonly command: string
	readonly subject: Subject<Attributes>
}

/**
 * A policy over subjects whose application attributes are `Attributes`: a
 * policy that reads an attribute the actor type lacks does not type-check.
 */
export interface Policy<Attributes = unknown> {
	readonly name: string
	readonly allows: (request: Request<Attributes>) => boolean
}

/** The policy that allows every subject to run every command: 0.1's behaviour, and the fixtures'. */
export const allowAll: Policy<unknown> = { name: "allowAll", allows: () => true }
