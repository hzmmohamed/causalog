// The offline page of the guide (docs-site/guide/offline.md): a request recorded on a phone, decided on the hub.
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"

// #region registry
export const leave = Registry.define({
	Staff: {
		CourierOnboarded: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Leave: {
		// The phone records the request: a fact (the courier asked), whatever the answer will be.
		DayOffRequested: {
			payload: { day: S.String },
			backlinks: { courier: "CourierOnboarded" },
			oneFactPer: ["courier", "day"],
			authoring: "device",
		},
		// Only the hub decides: a device's submission holding this tag is refused.
		DayOffDecided: {
			payload: { granted: S.Boolean, reason: S.String },
			backlinks: { request: "DayOffRequested" },
			oneFactPer: ["request"],
			authoring: "hub",
		},
	},
})
// #endregion registry

export const { Command, Query, Filter, Id } = Model.kit(leave)

export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })

// #region commands
/** On the phone, with or without a network: it decides nothing, so nothing can be stale. */
export const RequestDayOff = Command.record("DayOffRequested", { offline: true })

/** On the hub only: whether the depot can spare the courier is read from the hub's copy. */
export const DecideDayOff = Command.record("DayOffDecided", { offline: false })
// #endregion commands

// #region status
/** A courier's requests and the hub's decisions on them: one walk over the backlinks. */
export const DaysOff = Query.make("DaysOff", {
	description: "A courier's day-off requests and the decisions on them.",
	params: { courier: Id("CourierOnboarded") },
	sources: ({ courier }) =>
		Filter.or(
			Filter.tag("DayOffRequested").tracesTo(courier, { via: "courier" }),
			Filter.tag("DayOffDecided").tracesTo(courier, { via: "request.courier" })
		),
	fold: (f) =>
		f.list((event) =>
			event.tag === "DayOffRequested"
				? { request: event.id, day: event.payload.day }
				: { decides: event.backlinks.request, granted: event.payload.granted, reason: event.payload.reason }
		),
	bound: { events: 1_000 },
})

export type Status = "requested" | "granted" | "refused"

/** Each request with its status: "requested" until a decision traces to it. `Id` is the requests' id, typed by their tag. */
export const statusOf = <Id extends string>(
	entries: ReadonlyArray<{ request?: Id; day?: string; decides?: Id; granted?: boolean; reason?: string }>
) => {
	const decisions = new Map(entries.flatMap((e) => (e.decides === undefined ? [] : [[e.decides, e] as const])))
	return entries.flatMap((e) => {
		if (e.request === undefined) return []
		const decision = decisions.get(e.request)
		const status: Status = decision === undefined ? "requested" : decision.granted ? "granted" : "refused"
		return [{ request: e.request, day: e.day, status, reason: decision?.reason }]
	})
}
// #endregion status
