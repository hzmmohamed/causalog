/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for #535 (SY-9): the device's times are `DateTime` and `Duration`, never epoch numbers, and its string
// enums have one casing. A push drain's deadline is an optional instant (no number); a selection's freshness takes a
// `Duration.Input`; a run's duration is a `Duration`, and neither `RunStats` nor `RunRecord` holds `durationMs`; the
// failure kinds and the push tiers are the new literals only. The run-time half is `DeviceOptions.test.ts`.
// Checked by `pnpm typecheck`.

import { DateTime, Duration } from "effect"

import { PushScheduler, PushWorker, Replicator, StreamState } from "../device.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

const budget = { batchSize: 10, maxEventsPerBatch: 100 }

// drainPending's deadline is an instant, and optional: a drain with none compiles, a number does not.
type DrainOptions = Parameters<typeof PushWorker.drainPending>[0]
holds<Equals<DrainOptions["deadline"], DateTime.Utc | undefined>>()
holds<Equals<typeof budget extends DrainOptions ? true : false, true>>()
export const unbounded = PushWorker.drainPending(budget)
export const bounded = PushWorker.drainPending({ ...budget, deadline: DateTime.makeUnsafe(60_000) })
// @ts-expect-error #535: a drain's deadline is a DateTime.Utc, not epoch milliseconds
export const epoch = PushWorker.drainPending({ ...budget, deadline: 60_000 })
// @ts-expect-error #535: a drain's deadline is a DateTime.Utc, not a duration
export const relative = PushWorker.drainPending({ ...budget, deadline: Duration.seconds(25) })

// isFresh takes any Duration.Input as its time-to-live.
holds<Equals<Parameters<typeof StreamState.isFresh>[2], Duration.Input>>()

// A run's duration is a Duration, in the stats a run answers and in the record a store reads back.
holds<Equals<Replicator.RunStats["duration"], Duration.Duration>>()
holds<Equals<StreamState.RunRecord["duration"], Duration.Duration>>()
holds<Equals<"durationMs" extends keyof Replicator.RunStats ? true : false, false>>()
holds<Equals<"durationMs" extends keyof StreamState.RunRecord ? true : false, false>>()

// The failure kinds are the stop reasons' words, and a push tier is screaming snake: the new literals only.
holds<Equals<PushWorker.SyncFailureKind, "UNREACHABLE" | "STORAGE_FAILED">>()
holds<Equals<PushScheduler.PushTier, "REQUESTED" | "SELECTOR" | "RESIDUAL">>()
// @ts-expect-error #535: the failure kind's old literal is gone
export const unreachable: PushWorker.SyncFailureKind = "Unreachable"
// @ts-expect-error #535: the failure kind's old literal is gone
export const storage: PushWorker.SyncFailureKind = "Storage"
// @ts-expect-error #535: the push tier's old literal is gone
export const residual: PushScheduler.PushTier = "residual"

// A push window's tag is Pascal.
holds<Equals<PushScheduler.PushWindow["_tag"], "All" | "Since" | "OlderThan" | "Between">>()
