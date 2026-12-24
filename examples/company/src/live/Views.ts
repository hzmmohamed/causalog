/**
 * What each pane of the live demo shows, as plain data: the dispatcher's package and case tables, a courier's
 * packages, the footer of each device, the shared timeline and the banner of a broken rule. Every function reads a
 * `NetworkState` and returns the text the screen prints, so a page only lays it out.
 */
import type { DeviceId, LiveEvent, NetworkState, RuleBreak } from "./Network.ts"

type Lane = DeviceId | "hub"

/** The events the timeline draws. */
const timelineTags: ReadonlySet<string> = new Set(["PackageScanned", "CaseOpened", "CaseResolved"])

const laneOrder: ReadonlyArray<Lane> = ["dispatcher", "hub", "amira", "omar"]

const firstName: Record<"amira" | "omar", string> = { amira: "Amira", omar: "Omar" }

const shortRef = (ref: string) => `PKG-${ref.split("-").at(-1)}`

const reasons: Record<string, string> = { LATE: "Late", DAMAGED: "Damaged box", LOST: "Lost" }

/** Who opened an event, as the case table names it. */
const authors: Record<Lane, string> = {
	dispatcher: "Dispatcher",
	amira: "Amira's phone",
	omar: "Omar's phone",
	hub: "Hub",
}

/** The events of one place, with what follows from their backlinks. */
const index = (events: ReadonlyArray<LiveEvent>) => {
	const byId = new Map(events.map((event) => [event.id, event]))
	const parent = (event: LiveEvent | undefined, role: string) => byId.get(event?.backlinks.find((p) => p.role === role)?.id ?? "")
	/** The package a scan, or a case about a scan, concerns. */
	const packageOf = (event: LiveEvent | undefined): LiveEvent | undefined =>
		event?.tag === "CaseResolved"
			? packageOf(parent(event, "case"))
			: event?.tag === "CaseOpened"
				? packageOf(parent(event, "about"))
				: parent(parent(event, "assignment"), "package")
	const refOf = (event: LiveEvent | undefined) => {
		const pkg = packageOf(event)
		return pkg === undefined ? "" : shortRef(pkg.label)
	}
	const resolved = new Set(events.filter((e) => e.tag === "CaseResolved").flatMap((e) => e.backlinks.map((p) => p.id)))
	const openCases = events.filter((e) => e.tag === "CaseOpened" && !resolved.has(e.id))
	return { byId, parent, packageOf, refOf, openCases }
}

const brokenIds = (state: NetworkState): ReadonlySet<string> =>
	new Set(state.breaks.flatMap((entry) => entry.events.map((event) => event.id)))

const byRef = <T extends { readonly ref: string }>(rows: Array<T>) => rows.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))

/** The dispatcher's table: every package the device knows, with its courier, last scan and open cases. */
export const packageRows = (
	state: NetworkState,
	device: DeviceId
): ReadonlyArray<{
	ref: string
	courier?: string
	lastScan?: string
	openCases: number
	broken: boolean
	canAssign: boolean
}> => {
	const events = state.devices[device].events
	const { parent, packageOf, openCases } = index(events)
	const broken = brokenIds(state)
	return byRef(
		events
			.filter((event) => event.tag === "PackageRegistered")
			.map((pkg) => {
				const assignment = events.findLast((e) => e.tag === "PackageAssigned" && parent(e, "package") === pkg)
				const courier = parent(assignment, "courier")?.label
				const scan = events.findLast(
					(e) => e.tag === "PackageScanned" && packageOf(e) === pkg
				)
				const cases = openCases.filter((c) => packageOf(c) === pkg)
				return {
					ref: shortRef(pkg.label),
					...(courier === undefined ? {} : { courier }),
					...(scan === undefined ? {} : { lastScan: `${scan.time} ${scan.label}` }),
					openCases: cases.length,
					broken: cases.some((c) => broken.has(c.id)),
					canAssign: assignment === undefined,
				}
			})
	)
}

/** The dispatcher's open cases: the case's id, the package, the scan, the reason, who opened it and when. */
export const caseRows = (
	state: NetworkState,
	device: DeviceId
): ReadonlyArray<{ id: string; about: string; scan: string; reason: string; openedBy: string; at: string; broken: boolean }> => {
	const { parent, refOf, openCases } = index(state.devices[device].events)
	const broken = brokenIds(state)
	return openCases.map((c) => ({
		id: c.id,
		about: refOf(c),
		scan: `scan ${parent(c, "about")?.time ?? ""}`,
		reason: reasons[c.label] ?? c.label,
		openedBy: authors[c.origin],
		at: c.time,
		broken: broken.has(c.id),
	}))
}

/** A courier's own packages: where each scan stands with the hub. */
export const courierRows = (
	state: NetworkState,
	device: "amira" | "omar"
): ReadonlyArray<{
	ref: string
	status: "synced" | "waiting" | "refused" | "notScanned" | "broken"
	scannedAt?: string
	openCases: number
}> => {
	const events = state.devices[device].events
	const { parent, packageOf, openCases } = index(events)
	const broken = brokenIds(state)
	const name = device === "amira" ? "Amira Hassan" : "Omar Nabil"
	return byRef(
		events
			.filter((e) => e.tag === "PackageAssigned" && parent(e, "courier")?.label === name)
			.map((assignment) => {
				const pkg = parent(assignment, "package")!
				const scan = events.findLast((e) => e.tag === "PackageScanned" && packageOf(e) === pkg)
				const cases = openCases.filter((c) => packageOf(c) === pkg)
				const status =
					scan === undefined
						? "notScanned"
						: cases.some((c) => broken.has(c.id))
							? "broken"
							: scan.verdict !== undefined
								? "refused"
								: scan.synced
									? "synced"
									: "waiting"
				return {
					ref: shortRef(pkg.label),
					status,
					...(scan === undefined ? {} : { scannedAt: scan.time }),
					openCases: cases.length,
				} as const
			})
	)
}

/** The footer of a pane: the hub first, then each of the other devices, with a dot for how it stands. */
export const peers = (
	state: NetworkState,
	device: DeviceId
): ReadonlyArray<{ who: string; dot: "on" | "off" | "danger"; text: string }> => {
	const self = state.devices[device]
	const ruleBroke = state.breaks.length > 0
	const hub: { dot: "on" | "off" | "danger"; text: string } = !self.online
		? { dot: "off", text: `Hub · ${self.lastReachedHub === undefined ? "not reached yet" : `last reached ${self.lastReachedHub}`}` }
		: ruleBroke
			? { dot: "danger", text: device === "dispatcher" ? `Hub · position ${state.hub.position} · a rule broke` : "Hub · a rule broke" }
			: { dot: "on", text: `Hub · position ${state.hub.position}` }
	const others = (["dispatcher", "amira", "omar"] as const).filter((id) => id !== device).map((id) => {
		const other = state.devices[id]
		const waiting = other.waiting > 0 ? ` · ${other.waiting} waiting` : ""
		const last = device === "dispatcher" && other.lastAction !== undefined ? ` · ${other.lastAction.text} at ${other.lastAction.time}` : ""
		const who = id === "dispatcher" ? "Dispatcher" : firstName[id]
		const status = id === "dispatcher" ? (other.online ? "online" : "offline") : other.online ? (waiting === "" ? "synced" : "syncing") : "offline"
		return { who, dot: other.online ? "on" : "off", text: `${who} · ${status}${waiting}${last}` } as const
	})
	return [{ who: "Hub", ...hub }, ...others]
}

/** One column per event in time order, with the lanes that hold a copy and the device that still has to send it. */
export const timeline = (
	state: NetworkState
): ReadonlyArray<{ id: string; label: string; time: string; lanes: ReadonlyArray<DeviceId | "hub">; pendingOn?: DeviceId }> => {
	const places: ReadonlyArray<readonly [Lane, ReadonlyArray<LiveEvent>]> = [
		["dispatcher", state.devices.dispatcher.events],
		["hub", state.hub.events],
		["amira", state.devices.amira.events],
		["omar", state.devices.omar.events],
	]
	const all = index(places.flatMap(([, events]) => events))
	const columns = new Map<string, { event: LiveEvent; lanes: Array<Lane>; pendingOn?: DeviceId }>()
	for (const [lane, events] of places) {
		for (const event of events) {
			const column = columns.get(event.id) ?? { event, lanes: [] }
			column.lanes.push(lane)
			if (lane !== "hub" && !event.synced) column.pendingOn = lane
			columns.set(event.id, column)
		}
	}
	/** The tag in full, then the package, what the event says and its time: `PackageScanned 0044 · 09:05`. */
	const label = (event: LiveEvent) => {
		const ref = all.refOf(event).replace("PKG-", "")
		const detail = event.tag === "PackageScanned" ? [ref] : [ref, reasons[event.label] ?? event.label]
		return `${event.tag} ${[...detail, event.time].join(" · ")}`
	}
	return [...columns.values()]
		.filter(({ event }) => timelineTags.has(event.tag))
		.sort((a, b) => {
			const at = Date.parse(a.event.occurredAt) - Date.parse(b.event.occurredAt)
			return at !== 0 ? at : a.event.id < b.event.id ? -1 : 1
		})
		.map(({ event, lanes, pendingOn }) => ({
			id: event.id,
			label: label(event),
			time: event.time,
			lanes: laneOrder.filter((lane) => lanes.includes(lane)),
			...(pendingOn === undefined ? {} : { pendingOn }),
		}))
}

/** `OneOpenCasePerScan` → `One open case per scan`. */
const sentence = (name: string) => {
	const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
	return words.charAt(0).toUpperCase() + words.slice(1)
}

const joinNames = (names: ReadonlyArray<string>) =>
	names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

/** The banner of the first rule the merged events break; none while every rule holds. */
export const banner = (state: NetworkState): { rule: string; text: string } | undefined => {
	const broken: RuleBreak | undefined = state.breaks[0]
	if (broken === undefined) return undefined
	const everything = index([
		...state.hub.events,
		...Object.values(state.devices).flatMap((d) => d.events),
	])
	const same = state.breaks.filter((entry) => entry.rule === broken.rule).flatMap((entry) => entry.events)
	const origins = laneOrder
		.filter((lane): lane is DeviceId => lane !== "hub" && same.some((event) => event.origin === lane))
		.map((id) => (id === "dispatcher" ? "the dispatcher" : firstName[id]))
	const cases = same.map((event) => everything.byId.get(event.id)).filter((event) => event?.tag === "CaseOpened")
	const scan = everything.parent(cases[0], "about")
	const text =
		scan === undefined
			? `${sentence(broken.rule)}: ${joinNames(origins)} each wrote an event that the rule does not allow together.`
			: `${sentence(broken.rule)}: ${joinNames(origins)} each opened a case about ${everything.refOf(cases[0])}'s ${scan.time} scan${state.model === "unsafe" ? " while offline" : ""}.`
	return { rule: broken.rule, text }
}
