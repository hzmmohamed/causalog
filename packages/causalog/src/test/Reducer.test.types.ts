// Type tests for QL03a's reducers (`docs/architecture/reducers.md` §2.7): answers typed by the selected fields, and
// the definitions the kit refuses. Checked by `pnpm typecheck`.
import type { DateTime, Option } from "effect"

import { queryKit } from "../Query.js"
import { shipping } from "./fluentFixture.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { AnswerOf } from "../Query.js"

const { Query, Filter, Id } = queryKit(shipping)

type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const check = <T extends true>(t: T) => t

const scans = (pkg: EventIdBrand<"PackageRegistered">) =>
	Filter.or(
		Filter.tag("PackageAssigned").tracesTo(pkg, { via: "package" }),
		Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
	)

const Record = Query.make("Record", {
	description: "r",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) => scans(pkg),
	fold: (f) =>
		f.all({
			n: f.count(),
			courier: f.latest("PackageAssigned", "backlinks.courier"),
			places: f.set("PackageScanned", "payload.at"),
			last: f.max("PackageScanned", "occurredAt"),
			open: f.set("PackageAssigned", "id").exclude("PackageScanned", "assignment"),
			any: f.exists("PackageScanned"),
		}),
})
check<
	Exactly<
		AnswerOf<typeof Record>,
		{
			readonly n: number
			readonly courier: Option.Option<EventIdBrand<"CourierOnboarded">>
			readonly places: ReadonlyArray<string>
			readonly last: Option.Option<DateTime.Utc>
			readonly open: ReadonlyArray<EventIdBrand<"PackageAssigned">>
			readonly any: boolean
		}
	>
>(true)

const Grouped = Query.make("Grouped", {
	description: "g",
	params: {},
	sources: () => Filter.tag(["PackageAssigned", "PackageScanned"]),
	fold: (f) =>
		f.groupBy("PackageRegistered", { PackageAssigned: "package", PackageScanned: "assignment.package" }, { scans: f.count("PackageScanned") }),
})
check<Exactly<AnswerOf<typeof Grouped>, Readonly<Record<EventIdBrand<"PackageRegistered">, { readonly scans: number }>>>>(true)

const Rows = Query.make("Rows", {
	description: "l",
	params: {},
	sources: () => Filter.tag("PackageScanned"),
	fold: (f) => f.list({ at: "payload.at", shift: "backlinks.shift" }),
})
check<Exactly<AnswerOf<typeof Rows>, ReadonlyArray<{ readonly at: string; readonly shift: EventIdBrand<"ShiftStarted"> }>>>(true)

// The refusals.
Query.make("Refused", {
	description: "x",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) => scans(pkg),
	fold: (f) =>
		f.all({
			// @ts-expect-error -- `sum` is over numbers: `at` is a string
			a: f.sum("PackageScanned", "payload.at"),
			// @ts-expect-error -- a reducer over a tag the sources do not select
			b: f.count("DepotOpened"),
			// @ts-expect-error -- `shift` does not name a PackageAssigned
			c: f.count("PackageAssigned").exclude("PackageScanned", "shift"),
			// @ts-expect-error -- not a field of the payload
			d: f.latest("PackageScanned", "payload.nope"),
		}),
})
Query.make("RefusedGroup", {
	description: "x",
	params: {},
	sources: () => Filter.tag("PackageScanned"),
	fold: (f) =>
		// @ts-expect-error -- the path does not end at a DepotOpened
		f.groupBy("DepotOpened", { PackageScanned: "assignment.package" }, f.count()),
})
Query.make("RefusedNesting", {
	description: "x",
	params: {},
	sources: () => Filter.tag("PackageScanned"),
	fold: (f) =>
		f.all({
			// @ts-expect-error -- groupBy is a whole fold, not a reducer
			g: f.groupBy("PackageRegistered", { PackageScanned: "assignment.package" }, f.count()),
			// @ts-expect-error -- reduce is not a reducer
			r: f.reduce(0, (n) => n),
		}),
})
