/**
 * AU-4 (#494): authentication's two failures have one home, the root, and the
 * `Authentication` namespace names who signed in `SignedIn`, so the root has
 * one `Subject` (`Actor.Subject`).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import * as Root from "../index.js"

describe("AU-4: authentication's home", () => {
	it("exports Unauthenticated and AuthenticationUnavailable at the root only", () => {
		const names = Object.keys(Root.Authentication)
		expect(names).not.toContain("Unauthenticated")
		expect(names).not.toContain("AuthenticationUnavailable")
		expect(new Root.Unauthenticated()._tag).toBe("Unauthenticated")
		expect(new Root.AuthenticationUnavailable()._tag).toBe("AuthenticationUnavailable")
	})

	it.effect("a provider's refusal is the root's class", () =>
		Effect.gen(function* () {
			const table = Root.Authentication.test({ "token-mary": { subject: "mary" } })
			const refused = yield* Effect.flip(table.authenticate(Root.Authentication.Credential.bearer("token-eve")))
			expect(refused).toBeInstanceOf(Root.Unauthenticated)
			const signedIn: Root.Authentication.SignedIn = (yield* table.authenticate(Root.Authentication.Credential.bearer("token-mary"))).subject
			expect(signedIn.id).toBe("mary")
		})
	)
})
