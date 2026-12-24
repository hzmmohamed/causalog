import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"
import { PathAgreementViolated, StorageRejected, Unauthenticated } from "../StoreErrors.js"
import { ChainErrorSchema, DeprecatedEventSubmitted } from "../SyncPorts.js"

// The sync RPC serializes typed errors as JSON. With `S.Unknown` values,
// v4's JSON codec refused `metadata` and the server sent a Defect instead of
// the typed error (found migrating event-sync-server, Effect 4 wave 7).
// `AuthorizationError` is split into `Unauthenticated` and
// `DeprecatedEventSubmitted` (#494); the titles are kept, and the tests read
// the chain errors that took its place, through the wire's union.
describe("AuthorizationError on the JSON wire", () => {
	const encode = S.encodeSync(S.toCodecJson(ChainErrorSchema))

	it("encodes metadata as plain JSON, the v3 shape", () => {
		const chainId = "8f6f2f4e-8d1c-4d0e-9a51-2b1f3f7f0c11"
		const eventId = "bciqpvljkxek3ftozsksa54mwvxtplwtx5n3l2bn3hrzedkors37xqga"
		expect(
			encode(new DeprecatedEventSubmitted({ chainId, eventId: eventId as never, tag: "MemberRegistered" }))
		).toEqual({ _tag: "DeprecatedEventSubmitted", chainId, eventId, tag: "MemberRegistered" })
		const violations = [{ eventTag: "ParcelScanned", pathA: "a.courier", pathB: "b.courier", resolvedA: "x", resolvedB: "y" }]
		expect(encode(new PathAgreementViolated({ violations, chainId, eventId: "e2" }))).toEqual({
			_tag: "PathAgreementViolated",
			violations,
			chainId,
			eventId: "e2",
		})
	})

	it("encodes without metadata", () => {
		expect(encode(new Unauthenticated())).toEqual({ _tag: "Unauthenticated" })
		// A storage failure travels as its tag and the hub's own message, never a driver's error.
		expect(encode(new StorageRejected({ message: "The hub's store refused the chain." }))).toEqual({
			_tag: "StorageRejected",
			message: "The hub's store refused the chain.",
		})
	})
})
