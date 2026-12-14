/**
 * What admission reads from the registry (SEC02, `threat-model.md` §3 and §4
 * row 14): a `"device"` tag's write relation, `authoring: { device: { relation,
 * at } }`, and the lint that flags a `"device"` tag's unbounded string and
 * array fields.
 */
import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"

import { authoringOf, writeRelationOf } from "../EventRegistry.js"
import * as Registry from "../Registry.js"

describe("a device tag's write relation", () => {
	const registry = Registry.define({
		Fleet: {
			AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
			AssignmentMade: { payload: {}, backlinks: { courier: "AccountOpened" }, oneFactPer: "occurrence" },
			ParcelScanned: {
				payload: {},
				backlinks: { assignment: "AssignmentMade" },
				oneFactPer: "occurrence",
				authoring: { device: { relation: "assignedCourier", at: "assignment" } },
			},
		},
	})

	it("declares the relation and its anchor, and makes the tag a device tag", () => {
		expect(authoringOf(registry, "ParcelScanned")).toBe("device")
		expect(writeRelationOf(registry, "ParcelScanned")).toEqual({ relation: "assignedCourier", at: "assignment" })
		expect(writeRelationOf(registry, "AssignmentMade")).toBeUndefined()
	})

	it("describes the tag as a plain device tag: the relation is the hub's, not the wire's", () => {
		const plain = Registry.define({
			Fleet: {
				AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
				AssignmentMade: { payload: {}, backlinks: { courier: "AccountOpened" }, oneFactPer: "occurrence" },
				ParcelScanned: {
					payload: {},
					backlinks: { assignment: "AssignmentMade" },
					oneFactPer: "occurrence",
					authoring: "device",
				},
			},
		})
		expect(Registry.fingerprint(registry)).toBe(Registry.fingerprint(plain))
	})

	it("refuses an anchor that is not a backlink of the tag, and a relation with no name", () => {
		expect(() =>
			Registry.define({
				Fleet: {
					Pinged: {
						payload: {},
						oneFactPer: "occurrence",
						authoring: { device: { relation: "self", at: "shift" } },
					},
				},
			})
		).toThrow(/anchors its write relation "self" at "shift", but declares no backlink "shift"/)
		expect(() =>
			Registry.define({
				Fleet: {
					Root: { payload: {}, oneFactPer: "occurrence" },
					Pinged: {
						payload: {},
						backlinks: { root: "Root" },
						oneFactPer: "occurrence",
						authoring: { device: { relation: "", at: "root" } },
					},
				},
			})
		).toThrow(/it is "device", "hub" or \{ device: \{ relation, at \} \}/)
	})
})

describe("the registry lint on a device tag's sizes (§4 row 14)", () => {
	it("warns on an unbounded string or array field of a device tag, not of a hub tag nor a bounded one", () => {
		const registry = Registry.define({
			Fleet: {
				Noted: {
					payload: {
						text: S.String,
						title: S.String.check(S.isMaxLength(80)),
						tags: S.Array(S.String.check(S.isMaxLength(20))),
						points: S.Array(S.Number).check(S.isMaxLength(500)),
						nested: S.Struct({ label: S.optional(S.String) }),
						count: S.Number,
					},
					oneFactPer: "occurrence",
					authoring: "device",
				},
				Published: { payload: { body: S.String }, oneFactPer: "occurrence" },
			},
		})
		expect(
			Registry.lint(registry).flatMap((w) => (w._tag === "UnboundedField" ? [[w.tag, w.path, w.kind]] : []))
		).toEqual([
			["Noted", "text", "string"],
			["Noted", "tags", "array"],
			["Noted", "nested.label", "string"],
		])
	})
})
