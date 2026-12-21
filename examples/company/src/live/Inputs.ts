/**
 * What the live demo's buttons send: the ids a command's input names, found among the events one device holds, and
 * the few labels of a pane that `Views.ts` leaves to the page (the shift, the waiting count, the dashed events).
 */
import type { DeviceId, LiveEvent } from "./Network.ts"

type Events = ReadonlyArray<LiveEvent>

const parent = (events: Events, event: LiveEvent | undefined, role: string) => {
	const id = event?.parents.find((p) => p.role === role)?.id
	return id === undefined ? undefined : events.find((e) => e.id === id)
}

/** `PKG-20261212-0041` → `PKG-0041`, as the tables print it. */
const shortRef = (ref: string) => `PKG-${ref.split("-").at(-1)}`

/** The package registered as `ref` (`PKG-0041`). */
export const packageOf = (events: Events, ref: string) =>
	events.find((e) => e.tag === "PackageRegistered" && shortRef(e.label) === ref)

const assignmentOf = (events: Events, pkg: LiveEvent | undefined) =>
	events.findLast((e) => e.tag === "PackageAssigned" && parent(events, e, "package") === pkg)

/** The last scan of the package `ref`. */
export const lastScanOf = (events: Events, ref: string) => {
	const pkg = packageOf(events, ref)
	return events.findLast(
		(e) => e.tag === "PackageScanned" && parent(events, parent(events, e, "assignment"), "package") === pkg
	)
}

/** The couriers the device knows, by name. */
export const couriers = (events: Events) =>
	events.filter((e) => e.tag === "CourierOnboarded").map((e) => ({ id: e.id, name: e.label }))

/** The input of a scan of `ref` by `courier` (`Amira Hassan`), at `place`; none for a package not assigned to them. */
export const scanInput = (events: Events, ref: string, courier: string, place: string) => {
	const latest = assignmentOf(events, packageOf(events, ref))
	const assignment = parent(events, latest, "courier")?.label === courier ? latest : undefined
	const shift = events.findLast((e) => e.tag === "ShiftStarted" && parent(events, e, "courier")?.label === courier)
	return assignment === undefined || shift === undefined ? undefined : { assignment: assignment.id, shift: shift.id, at: place }
}

/** When the courier's shift started (`08:02`). */
export const shiftStart = (events: Events, courier: string) =>
	events.findLast((e) => e.tag === "ShiftStarted" && parent(events, e, "courier")?.label === courier)?.time

/** The open cases, in the order the case table lists them. */
export const openCases = (events: Events) => {
	const resolved = new Set(events.filter((e) => e.tag === "CaseResolved").flatMap((e) => e.parents.map((p) => p.id)))
	return events.filter((e) => e.tag === "CaseOpened" && !resolved.has(e.id))
}

/** When `device` opened a case about the package `ref`, if it did. */
export const flaggedAt = (events: Events, device: DeviceId, ref: string) => {
	const pkg = packageOf(events, ref)
	return events.findLast(
		(e) =>
			e.tag === "CaseOpened" &&
			e.origin === device &&
			parent(events, parent(events, parent(events, e, "about"), "assignment"), "package") === pkg
	)?.time
}

/** The depot the couriers are onboarded at. */
export const depotOf = (events: Events) => events.find((e) => e.tag === "DepotOpened")?.id

/** The next package's ref: one past the highest the device knows, with the same day. */
export const nextRef = (events: Events) => {
	const refs = events.filter((e) => e.tag === "PackageRegistered").map((e) => e.label)
	const last = refs.reduce((max, ref) => Math.max(max, Number(ref.split("-").at(-1))), 0)
	const day = refs[0]?.split("-")[1] ?? "20261212"
	return `PKG-${day}-${String(last + 1).padStart(4, "0")}`
}

/** The events the device holds that the hub has not taken yet. */
export const pending = (events: Events) => events.filter((e) => !e.synced && e.verdict === undefined).map((e) => e.id)

/** `2 scans waiting`, or `3 events waiting` when not every waiting event is a scan. */
export const waitingText = (events: Events) => {
	const waiting = events.filter((e) => !e.synced && e.verdict === undefined)
	const scans = waiting.every((e) => e.tag === "PackageScanned")
	const noun = scans ? "scan" : "event"
	return `${waiting.length} ${noun}${waiting.length === 1 ? "" : "s"} waiting`
}
