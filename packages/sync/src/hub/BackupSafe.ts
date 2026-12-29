/**
 * The hub's **backup-safe watermark** (`docs/architecture/operations.md` §1):
 * the hub's `backupSafe` option, a position at or below the store's head that
 * every backup of the store holds. Devices delete synced events only below it.
 *
 * ```ts
 * const hub = Sync.layerHub({ admit, receive, backupSafe: BackupSafe.behind({ events: 10_000 }) })
 * ```
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect, Option } from "effect"

import { decodePosition } from "causalog/internal"
import { sequencePosition } from "causalog/store"

import type { StorageFailure } from "causalog"
import type { Position } from "causalog/store"

/**
 * How a hub declares its backup-safe watermark: from the store's head (an
 * instance-less store position, as hub commit tokens are) to a position at or
 * below it. A position past the head is read as the head.
 *
 * @since 0.1.0
 * @experimental
 */
export type BackupSafe = (head: Position) => Effect.Effect<Position, StorageFailure>

/**
 * The head itself: every acknowledged event is in every backup. For a hub
 * whose store is never restored (memory, tests).
 *
 * @since 0.1.0
 * @experimental
 */
export const atHead: BackupSafe = (head) => Effect.succeed(head)

/**
 * The head minus `events` sequence numbers (never below 0): for a store whose
 * backups lag its head by at most that many events (the point-in-time-recovery
 * window, sized by the host).
 *
 * @since 0.1.0
 * @experimental
 */
export const behind =
	(options: { readonly events: number }): BackupSafe =>
	(head) =>
		Effect.succeed(sequencePosition(Math.max(0, sequenceOf(head) - Math.max(0, Math.floor(options.events)))))

/** The sequence a hub position names (0 when it does not decode). */
const sequenceOf = (position: Position): number => {
	const envelope = decodePosition(position)
	return Option.isSome(envelope) ? envelope.value.seq : 0
}
