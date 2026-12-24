// The live demo's panes: what each device shows of the events it holds, in the words of the design page.
import { describe, expect, it } from "vitest"

import { banner, caseRows, courierRows, packageRows, peers, timeline } from "../src/live/Views.ts"

import type { DeviceId, DeviceState, LiveEvent, NetworkState } from "../src/live/Network.ts"

type Origin = DeviceId | "hub"

let position = 0
const ev = (
	id: string,
	tag: string,
	label: string,
	time: string,
	backlinks: Record<string, string> = {},
	extra: { origin?: Origin; synced?: boolean; verdict?: "refused" | "quarantined" } = {}
): LiveEvent => ({
	id,
	short: id.slice(0, 4),
	tag,
	shortTag: tag.replace(/^(Package|Case|Courier|Shift|Depot)/, "").replace(/ed$|ered$/, "") || tag,
	domain: "Org",
	label,
	backlinks: Object.entries(backlinks).map(([role, parent]) => ({ role, id: parent })),
	position: ++position,
	time,
	occurredAt: `2026-12-12T${time}:00.000Z`,
	synced: extra.synced ?? true,
	origin: extra.origin ?? "dispatcher",
	...(extra.verdict === undefined ? {} : { verdict: extra.verdict }),
})

const depot = ev("depot", "DepotOpened", "Cairo East · Cairo", "07:00")
const amira = ev("amira", "CourierOnboarded", "Amira Hassan", "07:05", { depot: "depot" })
const omar = ev("omar", "CourierOnboarded", "Omar Nabil", "07:06", { depot: "depot" })
const registered = [41, 42, 43, 44, 45, 46, 47].map((n) => ev(`p${n}`, "PackageRegistered", `PKG-20261212-00${n}`, "07:30"))
const holder = (n: number) => (n === 44 || n === 47 ? "omar" : "amira")
const assigned = [41, 42, 43, 44, 47].map((n) =>
	ev(`a${n}`, "PackageAssigned", `00${n} → ${holder(n) === "omar" ? "Omar" : "Amira"}`, "07:55", { package: `p${n}`, courier: holder(n) })
)
const shiftAmira = ev("shiftA", "ShiftStarted", "Amira · every 30 s", "08:02", { courier: "amira" }, { origin: "amira" })
const shiftOmar = ev("shiftO", "ShiftStarted", "Omar · every 30 s", "08:30", { courier: "omar" }, { origin: "omar" })
const base = [depot, amira, omar, ...registered, ...assigned, shiftAmira, shiftOmar]

const scan = (n: number, time: string, place: string, who: "amira" | "omar", synced = true) =>
	ev(`s${n}`, "PackageScanned", place, time, { assignment: `a${n}`, shift: who === "amira" ? "shiftA" : "shiftO" }, { origin: who, synced })
const scan41 = scan(41, "09:14", "Heliopolis hub", "amira")
const scan42 = (synced: boolean) => scan(42, "09:22", "Nasr City", "amira", synced)
const scan43 = (synced: boolean) => scan(43, "09:31", "Abbas El Akkad", "amira", synced)
const scan44 = scan(44, "09:05", "Maadi depot gate", "omar")
const caseLate = ev("c1", "CaseOpened", "LATE", "09:40", { about: "s41" }, { origin: "dispatcher" })
const caseDamaged = ev("c2", "CaseOpened", "DAMAGED", "09:41", { about: "s41" }, { origin: "amira" })

const device = (id: DeviceId, events: ReadonlyArray<LiveEvent>, rest: Partial<DeviceState> = {}): DeviceState => ({
	id,
	online: true,
	waiting: 0,
	events,
	...rest,
})

const offlineState: NetworkState = (() => {
	const shared = [...base, scan41, scan44, caseLate]
	return {
		model: "safe",
		devices: {
			dispatcher: device("dispatcher", shared, { lastReachedHub: "09:40" }),
			// Amira went offline before Omar's scan and the case reached the hub; Omar has not pulled her scan.
			amira: device("amira", [...base, scan41, scan42(false), scan43(false)], {
				online: false,
				waiting: 2,
				lastAction: { text: "scanned PKG-0043", time: "09:31" },
				lastReachedHub: "09:20",
			}),
			omar: device("omar", [...base, scan44], { lastAction: { text: "scanned PKG-0044", time: "09:05" } }),
		},
		hub: { position: 41, events: shared },
		breaks: [],
	}
})()

const onlineState: NetworkState = (() => {
	const shared = [...base, scan41, scan42(true), scan43(true), scan44, caseLate]
	return {
		model: "safe",
		devices: {
			dispatcher: device("dispatcher", shared),
			amira: device("amira", shared, { lastAction: { text: "scanned PKG-0043", time: "09:31" } }),
			omar: device("omar", shared, { lastAction: { text: "scanned PKG-0044", time: "09:05" } }),
		},
		hub: { position: 43, events: shared },
		breaks: [],
	}
})()

const brokenState: NetworkState = (() => {
	const shared = [...base, scan41, scan42(true), scan43(true), scan44, caseLate, caseDamaged]
	return {
		model: "unsafe",
		devices: {
			dispatcher: device("dispatcher", shared),
			amira: device("amira", shared, { lastAction: { text: "flagged PKG-0041", time: "09:41" } }),
			omar: device("omar", shared),
		},
		hub: { position: 44, events: shared },
		breaks: [
			{
				rule: "OneOpenCasePerScan",
				about: "c2",
				events: [
					{ id: "c1", origin: "dispatcher" },
					{ id: "c2", origin: "amira" },
				],
			},
		],
	}
})()

describe("packageRows", () => {
	it("lists each package with its courier, last scan and open cases, from what the device holds", () => {
		const rows = packageRows(offlineState, "dispatcher")
		expect(rows.slice(0, 6)).toEqual([
			{ ref: "PKG-0041", courier: "Amira Hassan", lastScan: "09:14 Heliopolis hub", openCases: 1, broken: false, canAssign: false },
			{ ref: "PKG-0042", courier: "Amira Hassan", openCases: 0, broken: false, canAssign: false },
			{ ref: "PKG-0043", courier: "Amira Hassan", openCases: 0, broken: false, canAssign: false },
			{ ref: "PKG-0044", courier: "Omar Nabil", lastScan: "09:05 Maadi depot gate", openCases: 0, broken: false, canAssign: false },
			{ ref: "PKG-0045", openCases: 0, broken: false, canAssign: true },
			{ ref: "PKG-0046", openCases: 0, broken: false, canAssign: true },
		])
		expect(rows[6]).toMatchObject({ ref: "PKG-0047", courier: "Omar Nabil", canAssign: false })
	})

	it("shows Amira's scans once her phone has synced", () => {
		const rows = packageRows(onlineState, "dispatcher")
		expect(rows[1]!.lastScan).toBe("09:22 Nasr City")
		expect(rows[2]!.lastScan).toBe("09:31 Abbas El Akkad")
	})

	it("marks the package whose cases broke a rule", () => {
		const rows = packageRows(brokenState, "dispatcher")
		expect(rows[0]).toMatchObject({ ref: "PKG-0041", openCases: 2, broken: true })
		expect(rows.slice(1).every((row) => !row.broken)).toBe(true)
	})

	it("counts only the cases a device holds, and not a resolved one", () => {
		const resolved = ev("r1", "CaseResolved", "FIXED", "09:50", { case: "c1" })
		const state: NetworkState = { ...onlineState, devices: { ...onlineState.devices, dispatcher: device("dispatcher", [...onlineState.devices.dispatcher.events, resolved]) } }
		expect(packageRows(state, "dispatcher")[0]!.openCases).toBe(0)
		expect(packageRows(state, "omar")[0]!.openCases).toBe(1)
	})
})

describe("caseRows", () => {
	it("lists the open cases with the scan they are about, the reason, who opened them and when", () => {
		expect(caseRows(offlineState, "dispatcher")).toEqual([
			{ id: "c1", about: "PKG-0041", scan: "scan 09:14", reason: "Late", openedBy: "Dispatcher", at: "09:40", broken: false },
		])
	})

	it("marks both cases of a broken rule", () => {
		expect(caseRows(brokenState, "dispatcher")).toEqual([
			{ id: "c1", about: "PKG-0041", scan: "scan 09:14", reason: "Late", openedBy: "Dispatcher", at: "09:40", broken: true },
			{ id: "c2", about: "PKG-0041", scan: "scan 09:14", reason: "Damaged box", openedBy: "Amira's phone", at: "09:41", broken: true },
		])
	})
})

describe("courierRows", () => {
	it("tells what Amira's phone keeps for itself while offline", () => {
		expect(courierRows(offlineState, "amira")).toEqual([
			{ ref: "PKG-0041", status: "synced", scannedAt: "09:14", openCases: 0 },
			{ ref: "PKG-0042", status: "waiting", scannedAt: "09:22", openCases: 0 },
			{ ref: "PKG-0043", status: "waiting", scannedAt: "09:31", openCases: 0 },
		])
	})

	it("shows Omar a package he has not scanned", () => {
		expect(courierRows(onlineState, "omar")).toEqual([
			{ ref: "PKG-0044", status: "synced", scannedAt: "09:05", openCases: 0 },
			{ ref: "PKG-0047", status: "notScanned", openCases: 0 },
		])
	})

	it("flags the scan with two open cases", () => {
		expect(courierRows(brokenState, "amira")[0]).toEqual({ ref: "PKG-0041", status: "broken", scannedAt: "09:14", openCases: 2 })
	})

	it("says a scan the hub turned down was refused", () => {
		const refused = scan(42, "09:22", "Nasr City", "amira", false)
		const state: NetworkState = {
			...onlineState,
			devices: { ...onlineState.devices, amira: device("amira", [...base, scan41, { ...refused, verdict: "refused" }, scan43(true)]) },
		}
		expect(courierRows(state, "amira")[1]).toMatchObject({ ref: "PKG-0042", status: "refused" })
	})
})

describe("peers", () => {
	it("gives the dispatcher the hub, then Amira offline with what she waits to send, then Omar", () => {
		expect(peers(offlineState, "dispatcher")).toEqual([
			{ who: "Hub", dot: "on", text: "Hub · position 41" },
			{ who: "Amira", dot: "off", text: "Amira · offline · 2 waiting · scanned PKG-0043 at 09:31" },
			{ who: "Omar", dot: "on", text: "Omar · synced · scanned PKG-0044 at 09:05" },
		])
	})

	it("gives an offline phone the last time it reached the hub", () => {
		expect(peers(offlineState, "amira")).toEqual([
			{ who: "Hub", dot: "off", text: "Hub · last reached 09:20" },
			{ who: "Dispatcher", dot: "on", text: "Dispatcher · online" },
			{ who: "Omar", dot: "on", text: "Omar · synced" },
		])
	})

	it("tells Omar that Amira is offline", () => {
		expect(peers(offlineState, "omar").map((p) => p.text)).toEqual(["Hub · position 41", "Dispatcher · online", "Amira · offline · 2 waiting"])
	})

	it("shows everyone synced when all are online", () => {
		expect(peers(onlineState, "dispatcher").map((p) => p.text)).toEqual([
			"Hub · position 43",
			"Amira · synced · scanned PKG-0043 at 09:31",
			"Omar · synced · scanned PKG-0044 at 09:05",
		])
		expect(peers(onlineState, "omar").map((p) => p.text)).toEqual(["Hub · position 43", "Dispatcher · online", "Amira · synced"])
	})

	it("turns the hub red when a rule broke", () => {
		expect(peers(brokenState, "dispatcher")[0]).toEqual({ who: "Hub", dot: "danger", text: "Hub · position 44 · a rule broke" })
		expect(peers(brokenState, "dispatcher")[1]!.text).toBe("Amira · synced · flagged PKG-0041 at 09:41")
		expect(peers(brokenState, "amira")[0]).toEqual({ who: "Hub", dot: "danger", text: "Hub · a rule broke" })
	})
})

describe("timeline", () => {
	const columns = timeline(offlineState)
	const find = (id: string) => columns.find((column) => column.id === id)!

	it("has a column for each scan and case, in time order, and none for the rest", () => {
		expect(columns.map((column) => [column.id, column.time])).toEqual([
			["s44", "09:05"],
			["s41", "09:14"],
			["s42", "09:22"],
			["s43", "09:31"],
			["c1", "09:40"],
		])
	})

	it("labels each column with its tag, the package and the time, as the design draws it", () => {
		expect(columns.map((column) => column.label)).toEqual([
			"PackageScanned 0044 · 09:05",
			"PackageScanned 0041 · 09:14",
			"PackageScanned 0042 · 09:22",
			"PackageScanned 0043 · 09:31",
			"CaseOpened 0041 · Late · 09:40",
		])
	})

	it("lists the lanes whose own events hold each event, in the order dispatcher, hub, Amira, Omar", () => {
		expect(find("s44").lanes).toEqual(["dispatcher", "hub", "omar"])
		expect(find("s41").lanes).toEqual(["dispatcher", "hub", "amira"])
		expect(find("c1").lanes).toEqual(["dispatcher", "hub"])
	})

	it("holds a scan only the phone has on that lane, pending there", () => {
		expect(find("s42")).toMatchObject({ lanes: ["amira"], pendingOn: "amira" })
		expect(find("s43")).toMatchObject({ lanes: ["amira"], pendingOn: "amira" })
		expect(find("s41").pendingOn).toBeUndefined()
	})

	it("draws a resolved case as a column of its own", () => {
		const resolved = ev("r1", "CaseResolved", "FIXED", "09:50", { case: "c1" })
		const state: NetworkState = { ...onlineState, hub: { ...onlineState.hub, events: [...onlineState.hub.events, resolved] } }
		const last = timeline(state).at(-1)!
		expect(last).toMatchObject({ id: "r1", label: "CaseResolved 0041 · FIXED · 09:50", lanes: ["hub"] })
	})
})

describe("timeline order", () => {
	it("sorts on the full instant, not on the HH:MM text", () => {
		const late = { ...ev("late", "PackageScanned", "Cairo", "08:12", { assignment: "a41", shift: "shiftA" }), occurredAt: "2026-12-12T11:40:00.000Z" }
		const state: NetworkState = { ...onlineState, hub: { ...onlineState.hub, events: [...onlineState.hub.events, late] } }
		const ids = timeline(state).map((column) => column.id)
		expect(ids.at(-1)).toBe("late")
	})
})

describe("banner", () => {
	it("is absent while no rule is broken", () => {
		expect(banner(offlineState)).toBeUndefined()
		expect(banner(onlineState)).toBeUndefined()
	})

	it("names the rule and the devices that each opened a case", () => {
		expect(banner(brokenState)).toEqual({
			rule: "OneOpenCasePerScan",
			text: "One open case per scan: the dispatcher and Amira each opened a case about PKG-0041's 09:14 scan while offline.",
		})
	})
})
