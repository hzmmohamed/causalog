/**
 * #538 (API G6g): credentials are built under `Authentication.Credential` (`bearer`, `cookie`, `serviceKey`), not at
 * the top of the namespace, and no shipped text builds a credential or an OIDC provider by its old name or casts a
 * provider's claims (AU-5, AU-6).
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"

import * as Authentication from "../Authentication.js"

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The repository's tracked files. */
const tracked = (): ReadonlyArray<string> =>
	execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((path) => path !== "")

const THIS_FILE = "packages/causalog/src/test/AuthenticationCredential.test.ts"

const isTestFile = (path: string): boolean => /\.test(\.types)?\.ts$/.test(path) || /(^|\/)test\//.test(path)

/**
 * The shipped files (#538's C4): `.ts` under packages' sources (test files and `test/` directories excluded) and
 * under examples' sources and tests, the packages' READMEs and AGENTS.md, the core's concept guides, and the docs
 * site's pages, scripts and components (its generated reference excluded).
 */
const shipped = (path: string): boolean =>
	!/(^|\/)(node_modules|dist)\//.test(path) &&
	((/^packages\/[^/]+\/src\//.test(path) && path.endsWith(".ts") && !isTestFile(path.slice(path.indexOf("/src/") + 5))) ||
		(/^examples\/[^/]+\/(src|test)\//.test(path) && path.endsWith(".ts")) ||
		/^packages\/[^/]+\/(README|AGENTS)\.md$/.test(path) ||
		(path.startsWith("packages/causalog/docs/concepts/") && path.endsWith(".md")) ||
		(path.startsWith("docs-site/") &&
			!path.startsWith("docs-site/reference/") &&
			!path.startsWith("docs-site/.vitepress/cache/") &&
			/\.(md|ts|vue)$/.test(path)))

/** The packages' test sources, this file excluded. */
const packageTest = (path: string): boolean =>
	path !== THIS_FILE && /^packages\/[^/]+\/src\/test\//.test(path) && path.endsWith(".ts")

/** A credential or the OIDC provider built by its old name. */
const OLD_NAME = /\bOidc\.bearer\b|\bAuthentication\.(bearer|cookie|serviceKey)\(/

/** A provider's claims cast to a type, where the provider should carry it. */
const CAST = /as Authentication\.Authenticated\b/

describe("#538: credentials", () => {
	it.effect.fails("#538: credentials are built under Authentication.Credential", () =>
		Effect.gen(function* () {
			// @ts-expect-error #538: not built yet
			const mary: Authentication.BearerCredential = Authentication.Credential.bearer("token-mary")
			expect(mary._tag).toBe("Bearer")
			expect(Redacted.value(mary.token)).toBe("token-mary")

			// @ts-expect-error #538: not built yet
			const ops: Authentication.CookieCredential = Authentication.Credential.cookie("token-ops")
			expect(ops._tag).toBe("Cookie")
			expect(Redacted.value(ops.value)).toBe("token-ops")

			// @ts-expect-error #538: not built yet
			const service: Authentication.ServiceKeyCredential = Authentication.Credential.serviceKey("svc", "s3cret")
			expect(service._tag).toBe("ServiceKey")
			expect(service.id).toBe("svc")
			expect(Redacted.value(service.secret)).toBe("s3cret")

			const token = Redacted.make("token-kept")
			// @ts-expect-error #538: not built yet
			const kept: Authentication.BearerCredential = Authentication.Credential.bearer(token)
			expect(kept.token).toBe(token)

			const table = Authentication.test({
				"token-mary": { subject: "mary" },
				"token-ops": { subject: "ops-1" },
				"svc:s3cret": { subject: "service-a" },
			})
			expect((yield* table.authenticate(mary)).subject.id).toBe("mary")
			expect((yield* table.authenticate(ops)).subject.id).toBe("ops-1")
			expect((yield* table.authenticate(service)).subject.id).toBe("service-a")

			const fromModule = yield* Effect.promise(() => import("../Authentication.js"))
			const fromRoot = (yield* Effect.promise(() => import("../index.js"))).Authentication
			for (const namespace of [fromModule, fromRoot]) {
				const keys = Object.keys(namespace)
				expect(keys).toContain("Credential")
				for (const moved of ["bearer", "cookie", "serviceKey"]) expect(keys).not.toContain(moved)
			}
		})
	)

	it.fails("#538: no shipped text builds a credential or an OIDC provider by its old name, or casts the claims", () => {
		// Each check flags the old form and not the new one, so an empty result is not a check that flags nothing.
		expect(OLD_NAME.test(`Authentication.bearer("t")`)).toBe(true)
		expect(OLD_NAME.test("yield* Oidc.bearer(options)")).toBe(true)
		expect(OLD_NAME.test(`Authentication.Credential.bearer("t")`)).toBe(false)
		expect(OLD_NAME.test("Oidc.provider(options)")).toBe(false)
		expect(CAST.test("x as Authentication.Authenticated<{ email: string }>")).toBe(true)
		expect(CAST.test("Authentication.Authenticated<{ email: string }>")).toBe(false)

		const files = tracked()
		const shippedFiles = files.filter(shipped)
		const testFiles = files.filter(packageTest)
		// The walks reach each listed place, so an empty result is not an empty walk.
		for (const prefix of [
			"packages/causalog/src/",
			"packages/auth-oidc/src/",
			"packages/auth-oidc/README.md",
			"packages/api/src/",
			"examples/company/src/",
			"docs-site/guide/",
		])
			expect(shippedFiles.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		for (const prefix of ["packages/causalog/src/test/", "packages/auth-oidc/src/test/", "packages/api/src/test/"])
			expect(testFiles.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		expect(testFiles).not.toContain(THIS_FILE)

		const read = (path: string) => readFileSync(join(root, path), "utf8")
		expect(shippedFiles.filter((path) => OLD_NAME.test(read(path)))).toEqual([])
		expect([...shippedFiles, ...testFiles].filter((path) => CAST.test(read(path)))).toEqual([])
	})
})
