/**
 * The sync decoders never throw (SP01, `docs/architecture/operations.md` §5):
 * malformed messages, made by fast-check from valid ones (the recorded traffic,
 * whose shapes are the schemas'), decode to a typed `SchemaError`, never to an
 * exception or a defect. Every RPC's payload decoder and exit decoder (the
 * hub reads one, the device the other) is covered, as JSON on the wire.
 */
import { Rpc } from "effect/rpc"
import { describe, expect, it } from "vitest"
import { Cause, Exit, Schema } from "effect"
import * as fc from "fast-check"

import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { PROTOCOL_VERSION } from "../protocol/SyncProtocol.js"
import { sessionsOf } from "./syncTraffic.js"

type Json = unknown

/** Every path into a JSON value: arrays by index, objects by key. */
const paths = (value: Json, prefix: ReadonlyArray<string | number> = []): Array<ReadonlyArray<string | number>> => [
	prefix,
	...(Array.isArray(value)
		? value.flatMap((v, i) => paths(v, [...prefix, i]))
		: value !== null && typeof value === "object"
			? Object.entries(value).flatMap(([k, v]) => paths(v, [...prefix, k]))
			: []),
]

/** `value` with the node at `path` replaced (`replacement` returns `undefined` to delete it). */
const edit = (value: Json, path: ReadonlyArray<string | number>, replacement: (old: Json) => Json): Json => {
	if (path.length === 0) return replacement(value)
	const [head, ...rest] = path
	if (Array.isArray(value)) {
		const copy = [...value]
		const next = edit(copy[head as number], rest, replacement)
		if (next === undefined && rest.length === 0) copy.splice(head as number, 1)
		else copy[head as number] = next
		return copy
	}
	const record = { ...(value as Record<string, Json>) }
	const next = edit(record[head as string], rest, replacement)
	if (next === undefined && rest.length === 0) delete record[head as string]
	else record[head as string] = next
	return record
}

/** A malformed variant of `valid`: one node replaced, deleted, wrapped or given an extra member. */
const mutation = (valid: Json): fc.Arbitrary<Json> => {
	const all = paths(valid)
	return fc.tuple(fc.constantFrom(...all), fc.integer({ min: 0, max: 4 }), fc.anything(), fc.string()).map(
		([path, kind, junk, key]) =>
			edit(valid, path, (old) => {
				switch (kind) {
					case 0:
						return junk
					case 1:
						return undefined
					case 2:
						return [old]
					case 3:
						return old !== null && typeof old === "object" && !Array.isArray(old) ? { ...old, [key]: junk } : String(old)
					default:
						return typeof old === "number" ? -old - 0.5 : typeof old === "string" ? `${old}\u0000` : null
				}
			})
	)
}

const rpcs = EventSyncRpcs.requests as ReadonlyMap<string, Rpc.AnyWithProps>
const exchanges = sessionsOf(PROTOCOL_VERSION).flatMap(([, s]) => s.exchanges)

/** Decodes and checks: a success, or a failure whose only reason is a `SchemaError`. Never a throw. */
const decodesToTypedResult = (schema: Schema.Top, input: unknown): boolean => {
	const exit = Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(input)
	if (Exit.isSuccess(exit)) return true
	const failures = exit.cause.reasons.filter(Cause.isFailReason)
	return failures.length === exit.cause.reasons.length && failures.every((r) => Schema.isSchemaError(r.error))
}

describe("the sync decoders, fuzzed", () => {
	for (const [tag, rpc] of rpcs) {
		const samples = exchanges.filter((x) => x.rpc === tag)
		const payload = Schema.toCodecJson(rpc.payloadSchema)
		const exit = Schema.toCodecJson(Rpc.exitSchema(rpc))

		it(`${tag}: the recorded messages decode`, () => {
			expect(samples.length).toBeGreaterThan(0)
			for (const x of samples) {
				expect(Exit.isSuccess(Schema.decodeUnknownExit(payload as unknown as Schema.Codec<unknown, unknown>)(x.request))).toBe(true)
				expect(Exit.isSuccess(Schema.decodeUnknownExit(exit as unknown as Schema.Codec<unknown, unknown>)(x.response))).toBe(true)
			}
		})

		// Generated cases can pass vitest's 5 s default on CI's busy runner; 30 s is explicit (#427, #417).
		it(`${tag}: a malformed request decodes to a typed error, never a throw`, () => {
			fc.assert(
				fc.property(fc.oneof(fc.constantFrom(...samples).chain((x) => mutation(x.request)), fc.anything()), (input) =>
					decodesToTypedResult(payload, input)
				),
				{ numRuns: 300 }
			)
		}, 30_000)

		it(`${tag}: a malformed response decodes to a typed error, never a throw`, () => {
			fc.assert(
				fc.property(fc.oneof(fc.constantFrom(...samples).chain((x) => mutation(x.response)), fc.anything()), (input) =>
					decodesToTypedResult(exit, input)
				),
				{ numRuns: 300 }
			)
		}, 30_000)
	}
})
