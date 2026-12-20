// I10: the schema walk behind the `Secret` guard and the secret-field lint, past what #251's criteria tests reach.
import { Redacted, Schema as S, SchemaGetter } from "effect"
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

	it("finds a Secret or a Redacted that only a transformation's encoded side holds", () => {
		// The type side is a plain string; the encoded side, what is stored, is the secret.
		const stored = Access.Secret.pipe(
			S.decodeTo(S.String, {
				decode: SchemaGetter.transform((secret: string) => secret),
				encode: SchemaGetter.transform((plain: string) => plain as Access.Secret),
			})
		)
		const redacted = S.Redacted(S.String).pipe(
			S.decodeTo(S.Number, {
				decode: SchemaGetter.transform((value: Redacted.Redacted<string>) => Number(Redacted.value(value))),
				encode: SchemaGetter.transform((n: number) => Redacted.make(String(n))),
			})
		)
		expect(stored.ast._tag).toBe("String")
		expect(secretsOf(S.Struct({ stored, redacted }))).toEqual([
			{ path: "stored", kind: "Secret" },
			{ path: "redacted", kind: "Redacted" },
		])
	})

	it("finds a Secret that only a suspend reaches, in a recursive schema", () => {
		interface Chain {
			readonly label: string
			readonly next: Chain | null
			readonly key?: Access.Secret
		}
		interface ChainEncoded {
			readonly label: string
			readonly next: ChainEncoded | null
			readonly key?: string
		}
		const Chain: S.Codec<Chain, ChainEncoded> = S.Struct({
			label: S.String,
			next: S.NullOr(S.suspend((): S.Codec<Chain, ChainEncoded> => Chain)),
			key: S.optionalKey(S.suspend(() => Access.Secret)),
		})
		expect(secretsOf(S.Struct({ chain: Chain }))).toEqual([{ path: "chain.key", kind: "Secret" }])
	})

	it("reports a class field's members once", () => {
		class Keyed extends S.Class<Keyed>("Keyed")({ key: Access.Secret }) {}
		class Linked extends S.Class<Linked>("Linked")({ token: S.String }) {}
		expect(secretsOf(S.Struct({ k: Keyed }))).toEqual([{ path: "k.key", kind: "Secret" }])
		expect(membersOf(S.Struct({ k: Linked })).map((m) => m.path)).toEqual(["k", "k.token"])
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

	it("refuses a Secret inside a class-typed field once", () => {
		class Keyed extends S.Class<Keyed>("Keyed")({ key: Access.Secret }) {}
		let message = ""
		try {
			Registry.define({ Identity: { KeyShared: { payload: { k: Keyed }, oneFactPer: "occurrence" } } })
		} catch (error) {
			message = (error as Error).message
		}
		expect(message).toMatch(/^Registry\.define: "KeyShared"'s payload holds a secret at "k\.key" \(a Secret\); /)
		expect(message.match(/"k\.key"/g)).toHaveLength(1)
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

	it("reports a class field's member once", () => {
		class Linked extends S.Class<Linked>("Linked")({ token: S.String }) {}
		const registry = Registry.define({ Identity: { LinkKept: { payload: { k: Linked }, oneFactPer: "occurrence" } } })
		expect(DomainLint.secretFields(registry).map((f) => [f.tag, f.field])).toEqual([["LinkKept", "k.token"]])
	})
})
