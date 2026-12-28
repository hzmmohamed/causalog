/** The SQLite store's `captureContext`: every filter read at one sequence number. */
import { DateTime, Duration, Effect } from "effect"
import { type StorageFailure } from "causalog"
import { sequencePosition } from "causalog/store"
import type { FilterExpr } from "causalog/store"
import type { Registry } from "causalog"
import type { CaptureOptions, ReadContext } from "causalog/store/authoring"
import { storageFailureOf } from "causalog/store/authoring"
import { ownPositions, seqPositionFor } from "causalog/internal"
import type { SqliteStoreConfig } from "./Config.js"
import type { Reads } from "./Read.js"

export const makeCaptureContext = <Reg extends Registry.Any>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly latestSequenceNumber: Effect.Effect<number, StorageFailure>
		readonly queryDecoded: Reads<Reg>["queryDecoded"]
	}
) => {
	const { table } = config
	const { instanceId, latestSequenceNumber, queryDecoded } = deps

	return {
		captureContext<const F extends Record<string, FilterExpr<Reg>>>(
			filters: F,
			options?: CaptureOptions<F>
		): Effect.Effect<ReadContext<Reg, F>, StorageFailure, never> {
			return Effect.gen({ self: this }, function* () {
				const startTime = yield* DateTime.now
				const filterKeys = Object.keys(filters)

				yield* Effect.logDebug("Capturing context", {
					filterCount: filterKeys.length,
					filterKeys: filterKeys.join(","),
				})

				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "captureContext",
					"context.filter_count": filterKeys.length,
					"context.filter_keys": filterKeys.join(","),
				})

				const maxSeq = yield* latestSequenceNumber

				yield* Effect.logDebug("Captured sequence number", {
					sequenceNumber: maxSeq,
				})

				yield* Effect.annotateCurrentSpan({
					"context.at_sequence": maxSeq,
				})

				const streams = yield* Effect.all(
					Object.fromEntries(
						Object.entries(filters).map(([key, filter]) => [
							key,
							ownPositions(queryDecoded(filter, { upTo: sequencePosition(maxSeq) })),
						])
					)
				)

				const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

				yield* Effect.annotateCurrentSpan({
					"context.duration_ms": durationMs,
					"context.stream_count": Object.keys(streams).length,
				})

				yield* Effect.logDebug("Context captured successfully", {
					atSequence: maxSeq,
					filterCount: filterKeys.length,
					durationMs,
				})

				return {
					// TS limitation: `Object.entries`/`Object.fromEntries` drop the
					// record's keys, so the per-key stream types are restated.
					streams: streams as ReadContext<Reg, F>["streams"],
					at: seqPositionFor(instanceId)(maxSeq),
					filters,
					...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
				}
			}).pipe(
				Effect.withSpan("causalog.sqlite.captureContext", {
					attributes: {
						"eventstore.table": table,
					},
				}),
				Effect.tapError((e) =>
					Effect.all([
						Effect.logError("Failed to capture context", { error: String(e) }),
						Effect.annotateCurrentSpan({
							"context.error": String(e),
							"context.success": false,
						}),
					])
				),
				// A storage failure passes through as it is; anything else is classified by its cause.
				Effect.mapError((e: unknown) => storageFailureOf(e, `captureContext failed: ${String(e)}`))
			)
		},
	}
}
