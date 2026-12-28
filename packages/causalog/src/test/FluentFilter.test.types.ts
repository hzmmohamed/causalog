// AE03 type tests, ported from the study's probes
// (`docs/architecture/api-ergonomics/probes.ts`, P3): `via` is the role paths
// from the leaf's tag to the id's tag, so a misspelt path, or one to another
// tag, does not compile. `tsgo --noEmit` over this file is the test.
import { Filter } from "./fluentFixture.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { PathsTo } from "../Filter.js"
import type { shipping } from "./fluentFixture.js"

declare const pkg: EventIdBrand<"PackageRegistered">
declare const depot: EventIdBrand<"DepotOpened">
declare const account: EventIdBrand<"AccountOpened">
declare const scan: EventIdBrand<"PackageScanned">

type Events = (typeof shipping)["events"]

// The paths, as the editor completes them.
export const toPackage: "assignment.package" = null as unknown as PathsTo<Events, "PackageScanned", "PackageRegistered">
export const toDepot: "assignment.courier.depot" | "shift.courier.depot" = null as unknown as PathsTo<
	Events,
	"PackageScanned",
	"DepotOpened"
>
export const toAccount: "courier.account" | "supervisor" = null as unknown as PathsTo<
	Events,
	"ShiftStarted",
	"AccountOpened"
>
// No path to an event that is not an ancestor.
export const noPath: never = null as unknown as PathsTo<Events, "PackageRegistered", "PackageScanned">

// A correct path compiles.
Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
Filter.tag("PackageScanned").tracesTo(depot, { via: "shift.courier.depot" })
Filter.tag("ShiftStarted").tracesTo(account, { anyRole: "AccountOpened" })
Filter.tag("PackageScanned")
	.tracesTo(pkg, { via: "assignment.package" })
	.tracesTo(depot, { via: "assignment.courier.depot" })
	.where({ by: "ann" })
// Over several tags: a path that leads there from each of them.
Filter.tag("PackageAssigned", "ShiftStarted").tracesTo(depot, { via: "courier.depot" })
// A path from each, but not the same one: anyRole.
Filter.tag("PackageScanned", "PackageAssigned").tracesTo(pkg, { anyRole: "PackageRegistered" })
Filter.tag("PackageRegistered").only(pkg)
// A path through a union backlink, to either member.
Filter.tag("NoteAdded").tracesTo(pkg, { via: "subject" })
Filter.tag("NoteAdded").tracesTo(depot, { via: "subject" })
Filter.tag("PackageRegistered").where({ ref: "P-1", weight: 2 })
// tracesToAny: the same ids and paths as tracesTo, any of the ids.
Filter.tag("PackageScanned")
	.tracesToAny([pkg, pkg], { via: "assignment.package" })
	.tracesToAny([depot], { via: "shift.courier.depot" })
	.where({ by: "ann" })
Filter.tag("PackageScanned", "PackageAssigned").tracesToAny([pkg], { anyRole: "PackageRegistered" })
// #503 (FL-3): tracesToAll, the same ids and paths as tracesToAny, every one of the ids.
Filter.tag("PackageScanned")
	.tracesToAll([pkg, pkg], { via: "assignment.package" })
	.tracesTo(depot, { via: "shift.courier.depot" })
	.where({ by: "ann" })
Filter.tag("PackageScanned", "PackageAssigned").tracesToAll([pkg], { anyRole: "PackageRegistered" })

// @ts-expect-error a misspelt path
Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.pakage" })
// @ts-expect-error a path that leads to another tag than the id's
Filter.tag("PackageScanned").tracesTo(pkg, { via: "shift.courier" })
// @ts-expect-error a path that is not one from every tag of the filter
Filter.tag("PackageScanned", "PackageAssigned").tracesTo(pkg, { via: "assignment.package" })
// @ts-expect-error an ancestor the tag cannot reach, path-free
Filter.tag("PackageRegistered").tracesTo(scan, { anyRole: "PackageScanned" })
// @ts-expect-error anyRole names the id's own tag
Filter.tag("PackageScanned").tracesTo(pkg, { anyRole: "DepotOpened" })
// @ts-expect-error tracesToAny: an id that is not branded
Filter.tag("PackageScanned").tracesToAny(["pkg-1"], { via: "assignment.package" })
// @ts-expect-error tracesToAny: a misspelt path
Filter.tag("PackageScanned").tracesToAny([pkg], { via: "assignment.pakage" })
// @ts-expect-error tracesToAny: a path that leads to another tag than the ids'
Filter.tag("PackageScanned").tracesToAny([pkg], { via: "shift.courier" })
// @ts-expect-error tracesToAny: a path that is not one from every tag of the filter
Filter.tag("PackageScanned", "PackageAssigned").tracesToAny([pkg], { via: "assignment.package" })
// @ts-expect-error tracesToAny: an ancestor the tag cannot reach, path-free
Filter.tag("PackageRegistered").tracesToAny([scan], { anyRole: "PackageScanned" })
// @ts-expect-error #503: tracesTo takes one id; several are tracesToAll or tracesToAny
Filter.tag("PackageScanned").tracesTo([pkg, pkg], { via: "assignment.package" })
// @ts-expect-error #503: tracesTo takes one id, not an array of one
Filter.tag("PackageScanned").tracesTo([pkg], { via: "assignment.package" })
// @ts-expect-error tracesToAll: an id that is not branded
Filter.tag("PackageScanned").tracesToAll(["pkg-1"], { via: "assignment.package" })
// @ts-expect-error tracesToAll: one id, not an array
Filter.tag("PackageScanned").tracesToAll(pkg, { via: "assignment.package" })
// @ts-expect-error tracesToAll: a misspelt path
Filter.tag("PackageScanned").tracesToAll([pkg], { via: "assignment.pakage" })
// @ts-expect-error tracesToAll: a path that leads to another tag than the ids'
Filter.tag("PackageScanned").tracesToAll([pkg], { via: "shift.courier" })
// @ts-expect-error tracesToAll: a path that is not one from every tag of the filter
Filter.tag("PackageScanned", "PackageAssigned").tracesToAll([pkg], { via: "assignment.package" })
// @ts-expect-error tracesToAll: an ancestor the tag cannot reach, path-free
Filter.tag("PackageRegistered").tracesToAll([scan], { anyRole: "PackageScanned" })
// @ts-expect-error tracesToAll: anyRole names the ids' own tag
Filter.tag("PackageScanned").tracesToAll([pkg], { anyRole: "DepotOpened" })
// @ts-expect-error an id of another tag
Filter.tag("PackageRegistered").only(depot)
// @ts-expect-error a payload field the tag does not have
Filter.tag("PackageRegistered").where({ name: "P-1" })
// @ts-expect-error the options form for lineage is gone (DR-15)
Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: [pkg] } })
// @ts-expect-error the options form for ids is gone
Filter.tag("PackageRegistered", { ids: [pkg] })
