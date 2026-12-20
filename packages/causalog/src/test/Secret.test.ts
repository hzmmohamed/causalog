// I10: the schema walk behind the `Secret` guard and the secret-field lint, past what #251's criteria tests reach.
import { Schema as S } from "effect"
import { describe, expect, it } from "vitest"

import * as DomainLint from "../DomainLint.js"
import * as Registry from "../Registry.js"
import * as Access from "../access/Access.js"
import { holdsDigest, membersOf, secretsOf } from "../access/Secret.js"

describe("secretsOf", () => {
	it("finds a Secret or a Redacted behind an optional key, an array, a union, an Option and a record", () => {
		const schema = S.Struct({
			plain: S.String,
			maybe: S.optionalKey(Access.Secret),
			many: S.Array(S.Redacted(S.String)),
			either: S.NullOr(Access.Secret),
			later: S.Option(S.Redacted(S.Number)),
			byName: S.Record(S.String, Access.Secret),
			fromValue: S.RedactedFromValue(S.String),
		})
		expect(secretsOf(schema)).toEqual([
			{ path: "maybe", kind: "Secret" },
			{ path: "many", kind: "Redacted" },
			{ path: "either", kind: "Secret" },
			{ path: "later", kind: "Redacted" },
			{ path: "byName", kind: "Secret" },
			{ path: "fromValue", kind: "Redacted" },
		])
	})

	it("reports every field that shares one schema, and reads a recursive schema once round its cycle", () => {
		expect(secretsOf(S.Struct({ a: Access.Secret, b: Access.Secret })).map((at) => at.path)).toEqual(["a", "b"])

		interface Node {
			readonly key: string
			readonly children: ReadonlyArray<Node>
		}
		const Node: S.Codec<Node> = S.Struct({ key: Access.Secret, children: S.Array(S.suspend(() => Node)) })
		expect(secretsOf(S.Struct({ root: Node }))).toEqual([{ path: "root.key", kind: "Secret" }])
	})

	it("keeps a Secret's and a Digest's marker through a further annotation", () => {
		expect(secretsOf(S.Struct({ k: Access.Secret.annotate({ description: "a key" }) }))).toEqual([
			{ path: "k", kind: "Secret" },
		])
		expect(holdsDigest(Access.Digest.annotate({ description: "a digest" }).ast)).toBe(true)
		expect(holdsDigest(S.optionalKey(Access.Digest).ast)).toBe(true)
		expect(holdsDigest(S.String.ast)).toBe(false)
	})

	it("lists nested members by path", () => {
		const schema = S.Struct({ link: S.Struct({ token: S.String }), tags: S.Array(S.String) })
		expect(membersOf(schema).map((m) => m.path)).toEqual(["link", "link.token", "tags"])
	})
})

describe("the Secret guard", () => {
	it("refuses a revision whose payload holds a Secret, naming revisePayload, the tag and the field", () => {
		const registry = Registry.define({ Identity: { KeySet: { payload: { label: S.String }, oneFactPer: "occurrence" } } })
		expect(() =>
			registry.revisePayload("KeySet", {
				payload: S.Struct({ label: S.String, key: Access.Secret }),
				upcast: (old) => ({ ...old, key: "" as Access.Secret }),
			})
		).toThrow(/^revisePayload: "KeySet"'s payload holds a secret at "key" \(a Secret\)/)
	})

	it("builds a payload that holds a Digest", () => {
		expect(() =>
			Registry.define({ Identity: { LinkIssued: { payload: { digest: Access.Digest }, oneFactPer: "occurrence" } } })
		).not.toThrow()
	})
})

describe("DomainLint.secretFields", () => {
	it("reads nested fields and names in any case", () => {
		const registry = Registry.define({
			Identity: {
				LinkShared: { payload: { link: S.Struct({ token: S.String }), Password: S.optionalKey(S.String) }, oneFactPer: "occurrence" },
			},
		})
		expect(DomainLint.secretFields(registry).map((f) => f.field)).toEqual(["link.token", "Password"])
		expect(DomainLint.secretFields(registry, { allow: ["LinkShared.link.token"] }).map((f) => f.field)).toEqual(["Password"])
	})
})
