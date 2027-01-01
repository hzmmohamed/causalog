/**
 * Compile-time check against the built `dist`, with `skipLibCheck: false` (every `.d.ts` checked): a consumer of
 * the published declarations writes a credential's type as `Authentication.AnyCredential`, and builds one with
 * `Authentication.Credential`. The declaration bundler keeps `Authentication.Credential` only as the value, so the
 * type form the docs give is `AnyCredential`. Run by `scripts/dist-smoke.ts` after `pnpm build`.
 */
import { Option, Redacted } from "effect"
import { Authentication } from "causalog"

const bearer: Authentication.AnyCredential = Authentication.Credential.bearer("token-mary")
const read: Option.Option<Authentication.AnyCredential> = Authentication.credentialOf({ authorization: "Bearer t" })
const members: Authentication.AnyCredential =
	null as unknown as Authentication.CookieCredential | Authentication.BearerCredential | Authentication.ServiceKeyCredential
const secretOf = (credential: Authentication.AnyCredential): string =>
	credential._tag === "Bearer"
		? Redacted.value(credential.token)
		: credential._tag === "Cookie"
			? Redacted.value(credential.value)
			: credential.id
const provider: Authentication.Provider<{}> = Authentication.test({ "token-mary": { subject: "mary" } })
export const answer = provider.authenticate(bearer)
export const all = [read, members, secretOf] as const

// The check is a real one: a wrong use of the type fails it.
// @ts-expect-error a Bearer credential has a token
export const wrong: Authentication.AnyCredential = { _tag: "Bearer" }
