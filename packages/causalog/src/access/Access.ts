/**
 * Access: the seam authorization plugs into (A02, merged into I02). A
 * {@link Policy} decides, at command time, whether a {@link Subject} may run a
 * command; the relations, permissions and the reference evaluator are the
 * A-todos (0.4, `docs/architecture/authorization.md`). Today the library
 * ships only the policy's type and {@link allowAll}.
 *
 * @module
 */
import type { Subject } from "./Subject.js"

export { Digest, type Subject } from "./Subject.js"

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
