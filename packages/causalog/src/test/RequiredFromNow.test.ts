/**
 * A backlink required of new events and absent on old ones (AE13,
 * `docs/architecture/required-backlinks.md` §5, tests 1, 2, 4, 5 and 6): the
 * registry side. `addBacklink(…, { required: "from-now" })` bumps the tag's
 * revision and records it as the key's `requiredFrom`; `Registry.describe`
 * and the fingerprint say so only for such a key; `Registry.evolution`
 * reports moving it. The stores' side is the conformance suite's
 * `requiredBacklinkContract.ts`; the type side is `RequiredFromNow.test.types.ts`.
 */
import { Effect, Option, Schema as S, SchemaAST } from "effect"
import { describe, expect, it } from "vitest"

import { isRequiredFromNow } from "../EventRegistry.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"

import type { RegistryDescription } from "../Registry.js"

const company = () =>
	Registry.define({
		Org: {
			DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
			DeviceReceived: { payload: { serial: S.String }, oneFactPer: ["serial"] },
			UniformIssued: { payload: { size: S.String }, oneFactPer: "occurrence" },
			CourierOnboarded: { payload: { name: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["name"] },
		},
	})

const zoomed = () =>
	company()
		.addBacklink("CourierOnboarded", { key: "device", target: "DeviceReceived", required: "from-now" })
		.addBacklink("CourierOnboarded", { key: "uniform", target: "UniformIssued", required: "from-now" })

describe('addBacklink(…, { required: "from-now" })', () => {
	it("bumps the tag's revision by one per call and records it as requiredFrom; revisePayload continues from it", () => {
		const registry = zoomed()
		const onboarded = registry.events.CourierOnboarded
		expect(onboarded.revision).toBe(2)
		const device = onboarded.backlinks.device
		const uniform = onboarded.backlinks.uniform
		expect(isRequiredFromNow(device) && device.requiredFrom).toBe(1)
		expect(isRequiredFromNow(uniform) && uniform.requiredFrom).toBe(2)
		// No migration: nothing derives the key for old events.
		expect((onboarded as { readonly backlinkMigrations?: unknown }).backlinkMigrations ?? []).toEqual([])
		// Other tags are untouched.
		expect(registry.events.DepotOpened.revision).toBe(0)

		const revised = registry.revisePayload("CourierOnboarded", {
			payload: S.Struct({ name: S.String, phone: S.String }),
			upcast: (old) => ({ ...old, phone: "" }),
		})
		expect(revised.events.CourierOnboarded.revision).toBe(3)
		// A later "from-now" key continues from the revised revision.
		const again = revised.addBacklink("CourierOnboarded", {
			key: "trainer",
			target: "DepotOpened",
			required: "from-now",
		})
		const trainer = again.events.CourierOnboarded.backlinks.trainer
		expect(again.events.CourierOnboarded.revision).toBe(4)
		expect(isRequiredFromNow(trainer) && trainer.requiredFrom).toBe(4)
	})

	it("throws at definition when given a migrate", () => {
		expect(() =>
			company().addBacklink("CourierOnboarded", {
				key: "device",
				target: "DeviceReceived",
				required: "from-now",
				migrate: (() => Effect.succeed(Option.none())) as never,
			})
		).toThrow(/required "from-now", so old events lack it; it takes no migrate/)
	})

	it("Command.record of the tag requires the key in its input", () => {
		const { Command } = Model.kit(zoomed())
		const record = Command.record("CourierOnboarded", { offline: true })
		const fields = (record.inputSchema as unknown as S.Struct<S.Struct.Fields>).fields
		expect(
			Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, SchemaAST.isOptional(field.ast)]))
		).toEqual({ name: false, depot: false, device: false, uniform: false })
	})
})

describe("Registry.describe and fingerprint", () => {
	/** The company registry's fingerprint before PR131, pinned (`RegistryDefine.test.ts`'s `companyFingerprint` set). */
	const before = "bciqjnpxvcsoiecbk77m3nqghux5o6rpkluqebrxjy2kdos7c6oquhca"

	it("describes a from-now key with requiredFrom, every other key with today's three members", () => {
		const described = Registry.describe(zoomed()).CourierOnboarded!
		expect(described.revision).toBe(2)
		expect(described.backlinks).toEqual({
			depot: { targets: ["DepotOpened"], union: false, required: true },
			device: { targets: ["DeviceReceived"], union: false, required: true, requiredFrom: 1 },
			uniform: { targets: ["UniformIssued"], union: false, required: true, requiredFrom: 2 },
		})
	})

	it("leaves the fingerprint of a registry without such a key as it was before PR131", () => {
		const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])
		const example = Registry.define({
			Cases: {
				CaseResolved: { payload: { outcome: S.String }, backlinks: { case: "CaseOpened" }, oneFactPer: ["case"] },
				CaseOpened: { payload: { reason: CaseReason }, backlinks: { about: "PackageScanned" }, oneFactPer: ["about", "reason"] },
			},
			Org: {
				DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
				CourierOnboarded: { payload: { name: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["name"] },
			},
			Shipping: {
				PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
				PackageAssigned: {
					payload: {},
					backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
					oneFactPer: ["package", "courier"],
				},
				ShiftStarted: {
					payload: { day: S.String, everySeconds: S.Int },
					backlinks: { courier: "CourierOnboarded" },
					oneFactPer: ["courier", "day"],
				},
				PackageScanned: {
					payload: { at: S.String, by: S.String },
					backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
					oneFactPer: ["assignment", "shift", "at"],
				},
			},
		})
		expect(Registry.fingerprint(example)).toBe(before)
		// A from-now key changes it.
		expect(
			Registry.fingerprint(
				example.addBacklink("CourierOnboarded", { key: "trainer", target: "DepotOpened", required: "from-now" })
			)
		).not.toBe(before)
	})
})

describe("Registry.evolution", () => {
	const deployed = Registry.describe(company())

	it("reports nothing for adding from-now keys with their bumps, or for turning one optional", () => {
		const next = Registry.describe(zoomed())
		expect(Registry.evolution(deployed, next)).toEqual([])
		const optional: RegistryDescription = {
			...next,
			CourierOnboarded: {
				...next.CourierOnboarded!,
				backlinks: {
					...next.CourierOnboarded!.backlinks,
					device: { targets: ["DeviceReceived"], union: false, required: false },
				},
			},
		}
		expect(Registry.evolution(next, optional)).toEqual([])
	})

	it("reports a from-now key required from a deployed revision (RequiredFromNotAfterRevision)", () => {
		// Hand-written: the API always bumps, so only a description can say this.
		const next: RegistryDescription = {
			...deployed,
			CourierOnboarded: {
				...deployed.CourierOnboarded!,
				backlinks: {
					...deployed.CourierOnboarded!.backlinks,
					device: { targets: ["DeviceReceived"], union: false, required: true, requiredFrom: 0 },
				},
			},
		}
		expect(Registry.evolution(deployed, next)).toMatchObject([
			{ _tag: "RequiredFromNotAfterRevision", tag: "CourierOnboarded", key: "device", requiredFrom: 0, deployed: 0 },
		])
	})

	it("reports a from-now key whose requiredFrom moved, or that became required of every event (RequiredFromMoved)", () => {
		const previous = Registry.describe(zoomed())
		const withDevice = (device: RegistryDescription[string]["backlinks"][string]): RegistryDescription => ({
			...previous,
			CourierOnboarded: {
				...previous.CourierOnboarded!,
				backlinks: { ...previous.CourierOnboarded!.backlinks, device },
			},
		})
		expect(
			Registry.evolution(
				previous,
				withDevice({ targets: ["DeviceReceived"], union: false, required: true, requiredFrom: 2 })
			)
		).toMatchObject([{ _tag: "RequiredFromMoved", tag: "CourierOnboarded", key: "device", from: 1, to: 2 }])
		expect(
			Registry.evolution(previous, withDevice({ targets: ["DeviceReceived"], union: false, required: true }))
		).toMatchObject([{ _tag: "RequiredFromMoved", tag: "CourierOnboarded", key: "device", from: 1, to: null }])
	})
})
