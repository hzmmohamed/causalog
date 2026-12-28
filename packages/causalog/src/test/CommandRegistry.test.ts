// T35 (first half), AE07 and R04 at run time: `Model.make` holds the listed
// commands by name; a command name listed twice is a `ModelInvalid` problem;
// a command lists in `requires` a requirement from
// another domain's kit and runs it over the one store. The types are in
// CommandRegistry.test.types.ts.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema as S } from "effect"

import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import * as Registry from "../Registry.js"
import { Memory } from "../memory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"

import type { EventId } from "../GraphNode.js"

const { Command } = Model.kit(stressRegistry)

const openOrg = () =>
	Command.make("OpenOrg", {
		description: "Opens an organization.",
		offline: true,
		input: {},
		emits: ["Organization"],
		handle: (_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
	})

describe("A model's commands (T35, AE07)", () => {
	it("Model.make holds the listed commands by name, one level down, frozen", () => {
		const command = openOrg()
		const model = Model.make("Orgs", { events: stressRegistry, commands: [command], queries: [] })
		expect(model.commands.OpenOrg).toBe(command)
		expect(Object.keys(model.commands)).toEqual(["OpenOrg"])
		expect(model.events).toBe(stressRegistry)
		expect(Object.isFrozen(model.commands)).toBe(true)
	})

	it("a command name listed twice is a ModelInvalid problem", () => {
		const make = () => Model.make("Orgs", { events: stressRegistry, commands: [openOrg(), openOrg()], queries: [] })
		expect(make).toThrow(Model.ModelInvalid)
		expect(make).toThrow('Model "Orgs" is invalid: command "OpenOrg" is listed more than once.')
		try {
			make()
		} catch (error) {
			expect((error as Model.ModelInvalid).problems).toEqual([
				{ _tag: "DuplicateCommandName", command: "OpenOrg", message: 'command "OpenOrg" is listed more than once' },
			])
		}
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
	const IssueReturns = Assets.Query.make("IssueReturns", {
		description: "How many times an issue was returned.",
		params: { issue: S.String },
		sources: ({ issue }) =>
			makeLineageEventFilter(assets, "DeviceReturned", {
				lineage: { DeviceIssued: [issue as EventId<"DeviceIssued">] },
			}),
		fold: (f) => f.reduce(0, (count) => count + 1),
	})
	const DeviceStillHeld = Assets.Requirement.make("Device still held", {
		over: IssueReturns,
		holds: (returns) => returns === 0,
		otherwise: Requirement.refuse("DeviceReturned", "This device was returned."),
		description: "The issue has no return.",
	})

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
				backlinks: { issue: input.issue as EventId<"DeviceIssued"> },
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
				backlinks: { deviceIssue: input.deviceIssue as EventId<"DeviceIssued"> },
			}),
	})

	it.layer(Memory.layer(company))("memory", (it) =>
		it.effect("passes while the device is held, refuses once it is returned", () =>
			Effect.gen(function* () {
				const issued = yield* issue.execute({ serial: "S-1" })
				if (Result.isFailure(issued)) return expect.fail("issue refused")
				const deviceIssue = issued.success.ids.issue

				const held = yield* scan.execute({ deviceIssue, at: "depot" })
				expect(Result.isSuccess(held)).toBe(true)

				const returned = yield* giveBack.execute({ issue: deviceIssue })
				expect(Result.isSuccess(returned)).toBe(true)

				const refused = yield* scan.execute({ deviceIssue, at: "door" })
				if (Result.isSuccess(refused)) return expect.fail("scan accepted after the return")
				expect(refused.failure).toMatchObject({
					_tag: "DeviceReturned",
				})
			})
		)
	)
})
