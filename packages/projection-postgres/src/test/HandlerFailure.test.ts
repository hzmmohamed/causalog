/**
 * The one rule that classifies a handler's failure (`Runtime.classifyFailure`),
 * which the tenure and the declared step share (T15): skip and record what the
 * handler cannot read, retry what is transient, poison the rest.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { StoredPayloadUndecodable } from "../../../causalog/src/StoreErrors.js"
import { classifyFailure, HandlerFailure } from "../Runtime.js"

/** What a handler that decodes its payload fails with on a payload its schema rejects. */
const schemaError = Effect.runSync(
	Effect.flip(S.decodeUnknownEffect(S.Struct({ n: S.Number }))({ n: "x" }))
)

describe("classifyFailure", () => {
	it("a payload the handler's schema rejects is a PAYLOAD skip", () => {
		expect(classifyFailure(schemaError)).toEqual(HandlerFailure.Skip({ reason: "PAYLOAD" }))
	})

	it("a stored row the handler fetched and cannot decode is a READ skip", () => {
		expect(
			classifyFailure(new StoredPayloadUndecodable({ eventId: "e", tag: "T", detail: "bad" }))
		).toEqual(HandlerFailure.Skip({ reason: "READ" }))
	})

	it("a deadlock or a lost connection is transient, not the event's", () => {
		expect(classifyFailure({ code: "40P01", message: "deadlock detected" })).toEqual(
			HandlerFailure.Transient()
		)
		expect(classifyFailure(new Error("Connection terminated unexpectedly"))).toEqual(
			HandlerFailure.Transient()
		)
	})

	it("any other failure, a plain Error or a thrown value, is poison", () => {
		expect(classifyFailure(new Error("the handler fails"))).toEqual(HandlerFailure.Poison())
		expect(classifyFailure("thrown")).toEqual(HandlerFailure.Poison())
	})
})
