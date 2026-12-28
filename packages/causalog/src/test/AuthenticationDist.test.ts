/**
 * #538 (API G6g): a consumer of the published declarations writes a credential's type as
 * `Authentication.AnyCredential`, and builds one with `Authentication.Credential`, with `skipLibCheck: false` (every
 * `.d.ts` checked). The bundler keeps `Authentication.Credential` only as the value, so the type form the docs give is
 * `AnyCredential`. The check reads `dist/`, which CI builds before it tests; without a build it is skipped.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const pkg = join(import.meta.dirname, "..", "..")
const built = existsSync(join(pkg, "dist", "index.d.ts"))
const tsgo = join(pkg, "..", "..", "node_modules", ".bin", "tsgo")

const consumer = `import { Option, Redacted } from "effect"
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
`

const tsconfig = {
	compilerOptions: {
		strict: true,
		skipLibCheck: false,
		noEmit: true,
		module: "NodeNext",
		moduleResolution: "NodeNext",
		target: "ES2022",
		lib: ["ES2022", "DOM", "DOM.Iterable"],
		types: ["node"],
	},
	include: ["consumer.ts"],
}

describe("The published credential type (AU-5)", () => {
	it.skipIf(!built)(
		"a consumer of dist writes a credential's type as Authentication.AnyCredential, with skipLibCheck false",
		() => {
			// Under the package, so `causalog` resolves to its own published declarations through `exports`.
			const dir = join(pkg, "build", "consumer-credential")
			mkdirSync(dir, { recursive: true })
			writeFileSync(join(dir, "consumer.ts"), consumer)
			writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig, null, "\t"))
			const run = () => execFileSync(tsgo, ["-p", join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" })
			expect(run).not.toThrow()

			// The check is a real one: a wrong use of the type fails it.
			writeFileSync(join(dir, "consumer.ts"), `${consumer}\nexport const wrong: Authentication.AnyCredential = { _tag: "Bearer" }\n`)
			expect(run).toThrow()
		},
		120_000
	)
})
