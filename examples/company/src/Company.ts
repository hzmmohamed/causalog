/**
 * The shipping company's model: a synthetic company, deep enough that its DAG has more than one level
 * (`docs/architecture/alchemy-integration.md` §3.4 for the Worker, `design/demo/decision.md` item 4 for its size).
 *
 *   Org        a depot is opened; couriers are onboarded at it
 *   Shipping   a package is registered, assigned to a courier; a courier starts a shift; a scan backlinks the
 *              assignment and the shift (two parents)
 *   Cases      a case is opened about a scan, then resolved
 *
 * There are no aggregates: a package's history is a query over the events that trace to it. `CompanyApi` is what
 * the Worker (`src/Api.ts`) serves and what the in-browser demo runs on the memory store.
 */
import { DateTime, Effect, Schema as S } from "effect"
import { Actor, Model, Registry, Rule } from "causalog"
import { Api } from "@causalog/api"

// ============================================================================
// Events
// ============================================================================

export const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])

/**
 * The events, one literal grouped by domain. Per event, `payload` and `oneFactPer` (what makes two recordings one
 * fact) are required; `backlinks` (default: none, a root event), `actor` and `description` are optional.
 */
export const company = Registry.define({
	Org: {
		DepotOpened: {
			payload: { name: S.String, city: S.String },
			oneFactPer: ["name"],
			description: "a depot's opening in a city",
		},
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name"],
			description: "a courier's onboarding at a depot",
		},
	},
	Shipping: {
		PackageRegistered: {
			payload: { ref: S.String },
			oneFactPer: ["ref"],
			description: "a package's registration by its reference",
		},
		PackageAssigned: {
			payload: {},
			// A backlink may cross domains, and a key may name backlinks as well as payload fields: one assignment of
			// a package to a courier is one fact, however often it is recorded.
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
			oneFactPer: ["package", "courier"],
		},
		ShiftStarted: {
			payload: { day: S.String, everySeconds: S.Int },
			backlinks: { courier: "CourierOnboarded" },
			oneFactPer: ["courier", "day"],
			description: "a courier's shift starting on a day, scanning every so many seconds",
		},
		PackageScanned: {
			payload: { at: S.String, by: S.String },
			backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
			oneFactPer: ["assignment", "shift", "at"],
		},
	},
	Cases: {
		CaseOpened: {
			payload: { reason: CaseReason },
			backlinks: { about: "PackageScanned" },
			oneFactPer: ["about", "reason"],
		},
		CaseResolved: {
			payload: { outcome: S.String },
			backlinks: { case: "CaseOpened" },
			oneFactPer: ["case"],
		},
	},
})

/** The store's table: the stack's `Graph.StoreSchema` applies its schema (`alchemy.run.ts`, L07). */
export const tableName = "company_events"

/**
 * Who scans a package: the courier, from the request (`src/Api.ts` reads it from a header). The actor is the
 * library's value (I02); the company's own type, the courier's name, is its `app` field.
 */
export const Courier = Actor.Service<{ readonly name: string }>()

/**
 * The courier named `name`, as the request context builds it: a person whose account is the name, signed in on
 * their phone; no name is the anonymous actor. (Until the `Authentication` port, the header is trusted.)
 */
export const courier = (name: string | undefined): Actor.Value<{ readonly name: string }> =>
	name === undefined
		? Actor.anonymous
		: Actor.make({
				principals: { account: name },
				authentication: { method: "DEVICE_KEY", strength: "SINGLE", at: DateTime.nowUnsafe() },
				app: { name },
			})

/** The name a scan records: the courier's, or "unknown" for an actor that is not a courier. */
export const courierName = (actor: Actor.Value<{ readonly name: string }>): string =>
	actor.kind === "person" || actor.kind === "break-glass" ? actor.app.name : "unknown"

const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(company)

// ============================================================================
// Queries: sources computed from parameters, and a fold. Every one is a `list` or an `exists`, so each is
// order-independent by construction. The queries requirements are over give their sources as a template
// (`{ template: (p) => … }`, QL05): the parameter only goes where an id goes, so what a command pins through
// them is read from the template without running the command (`Footprint.of`). The others keep the function
// form, which is probed.
// ============================================================================

/** A package's assignments: more than one would break `OneAssignmentPerPackage`. */
export const CurrentAssignment = Query.make("CurrentAssignment", {
	description: "Who a package is assigned to.",
	params: { pkg: Id("PackageRegistered") },
	sources: { template: (p) => Filter.tag("PackageAssigned").tracesTo(p.pkg, { via: "package" }) },
	fold: (f) => f.list((assignment) => ({ id: assignment.id, courier: assignment.parents.courier })),
	bound: { events: 100 },
})

/** A package's scans, in order. */
export const Scans = Query.make("Scans", {
	description: "A package's scans, in order.",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) =>
		Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),
	fold: (f) => f.list((scan) => ({ id: scan.id, at: scan.payload.at, by: scan.payload.by })),
	bound: { events: 10_000 },
})

/** One line of a package's timeline. */
export type TimelineEntry =
	| { readonly kind: "registered"; readonly id: string; readonly ref: string }
	| { readonly kind: "assigned"; readonly id: string; readonly courier: string }
	| { readonly kind: "scanned"; readonly id: string; readonly at: string; readonly by: string }
	| { readonly kind: "caseOpened"; readonly id: string; readonly reason: string }
	| { readonly kind: "caseResolved"; readonly id: string; readonly case: string; readonly outcome: string }

/** Everything that happened to a package, from its registration on: no aggregate holds it. */
export const PackageTimeline = Query.make("PackageTimeline", {
	description: "Everything that happened to a package.",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) =>
		Filter.or(
			Filter.tag("PackageRegistered").only(pkg),
			Filter.tag("PackageAssigned").tracesTo(pkg, { via: "package" }),
			Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),
			Filter.tag("CaseOpened").tracesTo(pkg, { via: "about.assignment.package" }),
			Filter.tag("CaseResolved").tracesTo(pkg, { via: "case.about.assignment.package" })
		),
	fold: (f) =>
		f.list((event): { readonly occurredAt: string } & TimelineEntry => {
			const occurredAt = DateTime.formatIso(event.occurredAt)
			switch (event.tag) {
				case "PackageRegistered":
					return { occurredAt, kind: "registered", id: event.id, ref: event.payload.ref }
				case "PackageAssigned":
					return { occurredAt, kind: "assigned", id: event.id, courier: event.parents.courier }
				case "PackageScanned":
					return { occurredAt, kind: "scanned", id: event.id, at: event.payload.at, by: event.payload.by }
				case "CaseOpened":
					return { occurredAt, kind: "caseOpened", id: event.id, reason: event.payload.reason }
				case "CaseResolved":
					return {
						occurredAt,
						kind: "caseResolved",
						id: event.id,
						case: event.parents.case,
						outcome: event.payload.outcome,
					}
			}
		}),
	bound: { events: 10_000 },
})

/** A case event, as the case queries list it: an opening, or the resolution of a case. */
export type CaseEntry = { readonly opened: string } | { readonly resolved: string }

/** The cases still open in a list of case entries. */
export const openCases = (entries: ReadonlyArray<CaseEntry>): ReadonlyArray<string> => {
	const resolved = new Set(entries.flatMap((entry) => ("resolved" in entry ? [entry.resolved] : [])))
	return entries.flatMap((entry) => ("opened" in entry && !resolved.has(entry.opened) ? [entry.opened] : []))
}

/** The cases about a scan, opened and resolved (`openCases` gives the open ones). */
export const CasesAboutScan = Query.make("CasesAboutScan", {
	description: "The cases opened about a scan.",
	params: { scan: Id("PackageScanned") },
	sources: {
		template: (p) =>
			Filter.or(
				Filter.tag("CaseOpened").tracesTo(p.scan, { via: "about" }),
				Filter.tag("CaseResolved").tracesTo(p.scan, { via: "case.about" })
			),
	},
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
	bound: { events: 1_000 },
})

/** The cases about packages scanned on the shifts of a depot's couriers (`openCases` gives the open ones). */
export const CasesByDepot = Query.make("CasesByDepot", {
	description: "The cases about a depot's scans.",
	params: { depot: Id("DepotOpened") },
	sources: ({ depot }) =>
		Filter.or(
			Filter.tag("CaseOpened").tracesTo(depot, { via: "about.shift.courier.depot" }),
			Filter.tag("CaseResolved").tracesTo(depot, { via: "case.about.shift.courier.depot" })
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
	bound: { events: 10_000 },
})

/** Whether a case was resolved. */
export const CaseResolution = Query.make("CaseResolution", {
	description: "Whether a case was resolved.",
	params: { case: Id("CaseOpened") },
	sources: { template: (p) => Filter.tag("CaseResolved").tracesTo(p.case, { via: "case" }) },
	fold: (f) => f.exists(),
	bound: { events: 100 },
})

// ============================================================================
// Requirements: a condition on a query's answer, checked where a command runs
// ============================================================================

export const PackageIsUnassigned = Requirement.make("PackageIsUnassigned", {
	over: CurrentAssignment,
	holds: (assignments) => assignments.length === 0,
	otherwise: refuse("PackageAlreadyAssigned", "This package is already assigned to a courier."),
})

export const NoOpenCase = Requirement.make("NoOpenCase", {
	over: CasesAboutScan,
	holds: (entries) => openCases(entries).length === 0,
	otherwise: refuse("CaseAlreadyOpen", "This scan already has an open case."),
})

export const CaseIsOpen = Requirement.make("CaseIsOpen", {
	over: CaseResolution,
	holds: (resolved) => !resolved,
	otherwise: refuse("CaseAlreadyResolved", "This case was already resolved."),
})

// ============================================================================
// Facts recorded from elsewhere: nothing is decided, so no command is written. Each is derived from its event
// (`Command.record`): named by the tag, its input the payload fields and backlinks, flat, its description made
// from the event's ("Records a courier's onboarding at a depot."). It appends that one event, under the tag in
// camel case (`courierOnboarded`).
// ============================================================================

export const DepotOpened = Command.record("DepotOpened", { offline: true }) //             input: { name, city }
export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true }) //   input: { name, depot }
export const PackageRegistered = Command.record("PackageRegistered", { offline: true }) // input: { ref }
export const ShiftStarted = Command.record("ShiftStarted", { offline: true }) //           input: { day, everySeconds, courier }

// ============================================================================
// Commands: something is decided. One definition each; `description`, `offline`, `input`, `emits` and `handle`
// are required, `requires` is optional. An input naming an event decodes only if the store holds it
// (`Id.existing`).
// ============================================================================

/** Online only: two dispatchers deciding offline could give one package to two couriers. */
export const AssignPackage = Command.make("AssignPackage", {
	description: "Assigns a package to a courier; refused if it is assigned already.",
	offline: false,
	input: { package: Id.existing("PackageRegistered"), courier: Id.existing("CourierOnboarded") },
	requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
	emits: ["PackageAssigned"],
	handle: (input, chain) =>
		chain.add("assignment", {
			tag: "PackageAssigned",
			payload: {},
			backlinks: { package: input.package, courier: input.courier },
		}),
})

/** Offline: a courier's phone records a scan without a network. The courier comes from the request. */
export const ScanPackage = Command.make("ScanPackage", {
	description: "Records that the courier scanned a package at a place, on a shift.",
	offline: true,
	input: { assignment: Id.existing("PackageAssigned"), shift: Id.existing("ShiftStarted"), at: S.String },
	emits: ["PackageScanned"],
	handle: (input, chain) =>
		Effect.map(Effect.service(Courier), (actor) =>
			chain.add("scan", {
				tag: "PackageScanned",
				payload: { at: input.at, by: courierName(actor) },
				backlinks: { assignment: input.assignment, shift: input.shift },
			})
		),
})

/**
 * `OpenCase`, decided online (the model's, below) or offline. Two desks deciding offline could both open a case
 * about one scan, which `OneOpenCasePerScan` forbids; the demo's last step builds the offline one on purpose
 * (`Checks.ts`), so `Verify` shows the merge that breaks the rule.
 */
export const makeOpenCase = (offline: boolean) =>
	Command.make("OpenCase", {
		description: "Opens a case about a scan; refused if the scan has an open case.",
		offline,
		input: { about: Id.existing("PackageScanned"), reason: CaseReason },
		requires: (input) => [NoOpenCase.for({ scan: input.about })],
		emits: ["CaseOpened"],
		handle: (input, chain) =>
			chain.add("case", { tag: "CaseOpened", payload: { reason: input.reason }, backlinks: { about: input.about } }),
	})

export const OpenCase = makeOpenCase(false)

export const ResolveCase = Command.make("ResolveCase", {
	description: "Resolves an open case with an outcome.",
	offline: true,
	input: { case: Id.existing("CaseOpened"), outcome: S.String },
	requires: (input) => [CaseIsOpen.for({ case: input.case })],
	emits: ["CaseResolved"],
	handle: (input, chain) =>
		chain.add("resolution", {
			tag: "CaseResolved",
			payload: { outcome: input.outcome },
			backlinks: { case: input.case },
		}),
})

// ============================================================================
// Rules: conditions on queries, over every event of a tag
// ============================================================================

/** A package has at most one assignment; under merge it needs coordination (AssignPackage is online). */
export const OneAssignmentPerPackage = Rule.always("OneAssignmentPerPackage", {
	over: CurrentAssignment,
	forEach: "PackageRegistered",
	holds: (assignments) => assignments.length <= 1,
	underMerge: "needsCoordination",
})

/** A scan has at most one open case; under merge it needs coordination (OpenCase is online). */
export const OneOpenCasePerScan = Rule.always("OneOpenCasePerScan", {
	over: CasesAboutScan,
	forEach: "PackageScanned",
	holds: (entries) => openCases(entries).length <= 1,
	underMerge: "needsCoordination",
})

/** A resolved case stays resolved, and still does after replicas merge. */
export const AResolvedCaseStaysResolved = Rule.stable("AResolvedCaseStaysResolved", {
	over: CaseResolution,
	forEach: "CaseOpened",
	holds: ({ before, after }) => !before || after,
	underMerge: "holds",
})

// ============================================================================
// The model and its Api
// ============================================================================

export const queries = [CurrentAssignment, Scans, PackageTimeline, CasesAboutScan, CasesByDepot, CaseResolution] as const

/** Every command of the model, listed once. */
export const commands = [
	DepotOpened,
	CourierOnboarded,
	PackageRegistered,
	AssignPackage,
	ShiftStarted,
	ScanPackage,
	OpenCase,
	ResolveCase,
] as const

export const Company = Model.make("Company", {
	events: company,
	commands,
	queries,
	rules: [OneAssignmentPerPackage, OneOpenCasePerScan, AResolvedCaseStaysResolved],
})

/** Every command and query a client of the Worker may reach, by value (DR-10: nothing else). */
export const CompanyApi = Api.make(Company, { expose: { commands, queries } })
