// The live demo as the docs page drives it: a seeded network behind plain promises, its state pushed on change, and
// the inputs its buttons build from the events a device holds.
import { describe, expect, it } from "vitest"

import * as inputs from "../src/live/Inputs.ts"
import { startSession } from "../src/live/Session.ts"

import type { NetworkState } from "../src/live/Network.ts"

/** Lets the state stream deliver what the last command changed. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("startSession", () => {
	it("hands the seeded state over, then each change, and refuses online-only commands offline", async () => {
		const states: Array<NetworkState> = []
		const session = await startSession((state) => states.push(state), { tickMs: 0 })
		try {
			const seeded = states.at(-1)!
			expect(seeded.model).toBe("safe")
			expect(seeded.devices.dispatcher.events.filter((e) => e.tag === "PackageRegistered")).toHaveLength(7)
			expect(seeded.devices.amira.events.filter((e) => e.tag === "CaseOpened")).toHaveLength(1)
			expect(session.needsHub("OpenCase")).toBe(true)
			expect(session.needsHub("AssignPackage")).toBe(true)
			expect(session.needsHub("ScanPackage")).toBe(false)

			await session.setOnline("amira", false)
			await settle()
			expect(states.at(-1)!.devices.amira.online).toBe(false)
			const scan = seeded.devices.amira.events.find((e) => e.tag === "PackageScanned")!
			expect(await session.run("amira", "OpenCase", { about: scan.id, reason: "DAMAGED" })).toEqual({
				_tag: "NeedsHub",
				command: "OpenCase",
			})
		} finally {
			await session.close()
		}
	})

	it("seeds the unsafe model without the case and lets a case open offline", async () => {
		let last: NetworkState | undefined
		const session = await startSession((state) => (last = state), { unsafe: true, tickMs: 0 })
		try {
			expect(last!.model).toBe("unsafe")
			expect(last!.devices.dispatcher.events.filter((e) => e.tag === "CaseOpened")).toHaveLength(0)
			expect(session.needsHub("OpenCase")).toBe(false)
		} finally {
			await session.close()
		}
	})
})

describe("inputs", () => {
	it("builds a scan from the phone's own events, and shows it waiting until the phone syncs", async () => {
		let state: NetworkState | undefined
		const session = await startSession((next) => (state = next), { tickMs: 0 })
		try {
			const amira = () => state!.devices.amira.events
			expect(inputs.shiftStart(amira(), "Amira Hassan")).toBe("08:02")
			expect(inputs.scanInput(amira(), "PKG-0047", "Amira Hassan", "Zamalek")).toBeUndefined()
			const input = inputs.scanInput(amira(), "PKG-0042", "Amira Hassan", "Nasr City")
			expect(input).toMatchObject({ at: "Nasr City" })

			await session.setOnline("amira", false)
			expect((await session.run("amira", "ScanPackage", input))._tag).toBe("Done")
			await settle()
			expect(inputs.waitingText(amira())).toBe("1 scan waiting")
			const waiting = inputs.pending(amira())
			expect(waiting).toHaveLength(1)
			expect(inputs.lastScanOf(amira(), "PKG-0042")?.id).toBe(waiting[0])

			await session.setOnline("amira", true)
			await session.sync("amira")
			await settle()
			expect(inputs.pending(amira())).toEqual([])
		} finally {
			await session.close()
		}
	})

	it("finds what the dispatcher's buttons name: the next ref, the depot, couriers, packages and open cases", async () => {
		let state: NetworkState | undefined
		const session = await startSession((next) => (state = next), { tickMs: 0 })
		try {
			const events = state!.devices.dispatcher.events
			expect(inputs.nextRef(events)).toBe("PKG-20261212-0048")
			expect(inputs.depotOf(events)).toBe(events.find((e) => e.tag === "DepotOpened")!.id)
			expect(inputs.couriers(events).map((c) => c.name)).toEqual(["Amira Hassan", "Omar Nabil"])
			expect(inputs.packageOf(events, "PKG-0045")?.tag).toBe("PackageRegistered")
			expect(inputs.openCases(events).map((c) => c.tag)).toEqual(["CaseOpened"])
			expect(inputs.flaggedAt(events, "dispatcher", "PKG-0041")).toBe(inputs.openCases(events)[0]!.time)
			expect(inputs.flaggedAt(events, "amira", "PKG-0041")).toBeUndefined()
		} finally {
			await session.close()
		}
	})
})
