// T35 (first half) and R04 at run time: `add` returns a new registry and
// leaves the one it was called on unchanged; a duplicate name is a
// construction error; a command lists in `requires` a requirement from
// another domain's kit and runs it over the one store. The types are in
// CommandRegistry.test.types.ts.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import * as Registry from "../Registry.js"
import { Memory } from "../memory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Command } = Model.kit(stressRegistry)

const openOrg = () =>
	Command.make("OpenOrg", {
		description: "Opens an organization.",
		offline: true,
		input: {},
		emits: ["Organization"],
		handle: (_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
	})

describe("CommandRegistry (T35)", () => {
	it("add returns a new registry; the one it was called on is unchanged", () => {
		const empty = new CommandRegistry(stressRegistry)
		const command = openOrg()
		const one = empty.add(command)
		expect(one).not.toBe(empty)
		expect(Object.keys(empty.commands)).toEqual([])
		expect(one.commands.OpenOrg).toBe(command)
		expect(one.eventRegistry).toBe(stressRegistry)
		expect(Object.isFrozen(one.commands)).toBe(true)
	})

	it("a duplicate name is a construction error", () => {
		const empty = new CommandRegistry(stressRegistry)
		const one = empty.add(openOrg())
		// The type rejects it too (CommandRegistry.test.types.ts); the cast
		// stands for a caller the types do not see.
		const untypedAdd = one.add.bind(one) as (definition: unknown) => unknown
		expect(() => untypedAdd(openOrg())).toThrow(
			'Command "OpenOrg" is already in this command registry.'
		)
	})
})

describe("A requirement of another registry (R04)", () => {
	// Assets owns DeviceReturned and the rule over it; Shipping shares
	// DeviceIssued (the same entry) and does not hold DeviceReturned.
	// The store's registry holds every tag.
	const company = Registry.define({
		Assets: {
			DeviceRegistered: { payload: { serial: S.String }, oneFactPer: ["serial"] },
			DeviceIssued: { payload: {}, backlinks: { device: "DeviceRegistered" }, oneFactPer: ["device"] },
			DeviceReturned: { payload: {}, backlinks: { issue: "DeviceIssued" }, oneFactPer: ["issue"] },
		},
		Shipping: {
			PackageScanned: { payload: { at: S.String }, backlinks: { deviceIssue: "DeviceIssued" }, oneFactPer: ["at", "deviceIssue"] },
		},
	})
	const assets = {
		events: {
			DeviceRegistered: company.events.DeviceRegistered,
			DeviceIssued: company.events.DeviceIssued,
			DeviceReturned: company.events.DeviceReturned,
		},
	}
	const shipping = {
		events: {
			DeviceRegistered: company.events.DeviceRegistered,
			DeviceIssued: company.events.DeviceIssued,
			PackageScanned: company.events.PackageScanned,
		},
	}

	// Each domain's kit: Assets' requirement is typed by Assets' registry.
	const Assets = Model.kit(assets)
	const Shipping = Model.kit(shipping)
	const DeviceStillHeld = Assets.Requirement.make("Device still held", {
		otherwise: Requirement.refuse("DeviceReturned", "This device was returned."),
		description: "The issue has no return.",
	})
		.input(S.Struct({ issue: S.String }))
		.filters(({ issue }) => ({
			returns: makeLineageEventFilter(assets, "DeviceReturned", {
				lineage: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] },
			}),
		}))
		.validate((_input, context) =>
			Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0)
		)

	const issue = Assets.Command.make("IssueDevice", {
		description: "Registers a device and issues it.",
		offline: true,
		input: { serial: S.String },
		emits: ["DeviceRegistered", "DeviceIssued"],
		handle: (input, chain) =>
			chain
				.add("device", { tag: "DeviceRegistered", payload: { serial: input.serial }, backlinks: {} })
				.add("issue", (c) => ({ tag: "DeviceIssued", payload: {}, backlinks: { device: c.refs.device } })),
	})

	const giveBack = Assets.Command.make("ReturnDevice", {
		description: "Returns an issued device.",
		offline: true,
		input: { issue: S.String },
		emits: ["DeviceReturned"],
		handle: (input, chain) =>
			chain.add("return", {
				tag: "DeviceReturned",
				payload: {},
				backlinks: { issue: input.issue as EventIdBrand<"DeviceIssued"> },
			}),
	})

	// Shipping's command lists Assets' requirement in `requires`.
	const scan = Shipping.Command.make("ScanPackage", {
		description: "Scans a package with an issued device; refused once the device is returned.",
		offline: false,
		input: { deviceIssue: S.String, at: S.String },
		requires: (input) => [DeviceStillHeld.for({ issue: input.deviceIssue })],
		emits: ["PackageScanned"],
		handle: (input, chain) =>
			chain.add("scan", {
				tag: "PackageScanned",
				payload: { at: input.at },
				backlinks: { deviceIssue: input.deviceIssue as EventIdBrand<"DeviceIssued"> },
			}),
	})

	it.layer(Memory.layer(company))("memory", (it) =>
		it.effect("passes while the device is held, refuses once it is returned", () =>
			Effect.gen(function* () {
				const issued = yield* issue.execute({ serial: "S-1" })
				if (Result.isFailure(issued)) return expect.fail("issue refused")
				const deviceIssue = issued.success.namedIds.issue

				const held = yield* scan.execute({ deviceIssue, at: "depot" })
				expect(Result.isSuccess(held)).toBe(true)

				const returned = yield* giveBack.execute({ issue: deviceIssue })
				expect(Result.isSuccess(returned)).toBe(true)

				const refused = yield* scan.execute({ deviceIssue, at: "door" })
				if (Result.isSuccess(refused)) return expect.fail("scan accepted after the return")
				expect(refused.failure).toMatchObject({
					_tag: "RequirementFailed",
					errorTypeName: "DeviceReturned",
				})
			})
		)
	)
})
