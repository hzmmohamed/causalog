/**
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * The lost-lease error on its own, so the checkpoint's fencing can raise it
 * without importing the lease module (`Lease.ts`).
 *
 * @internal
 * @module
 */
import { Data } from "effect"

/**
 * The projector no longer owns its lease: the lock session died, the heartbeat
 * could not prove it alive, or a checkpoint write was fenced off because
 * another instance claimed a newer epoch.
 *
 * `runWhileLeased` treats this as "go back to standby", never as fatal.
 */
export class ProjectorLeaseLostError extends Data.TaggedError("ProjectorLeaseLostError")<{
	readonly leaseKey: string
	readonly reason: string
}> {}

export const isLeaseLost = (e: unknown): e is ProjectorLeaseLostError => e instanceof ProjectorLeaseLostError
