// The company's requirements are named once and say how they refuse (AE04): the error name `refuse` is given stays a
// literal in the type, so it is the command's error; `.for(params)` binds a requirement to its query's parameters.
// Its queries carry their description in a field, which the Api shows (OpenAPI operation, MCP tool).
import type { AnswerOf, ErrorsOf, EventIdBrand, InputOf } from "graph-eventstore"
import type { Option } from "effect"
import { describe, expect, it } from "vitest"

import { Company, CurrentAssignment, PackageIsUnassigned, queries } from "../src/Company.ts"

type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/** Compiles only while `AssignPackage` refuses with exactly `PackageAlreadyAssigned`. */
const assignErrors: Exactly<ErrorsOf<typeof Company.commands, "AssignPackage">, "PackageAlreadyAssigned"> = true

/** The model built from lists keeps each command's input and each query's answer by name, one level down (AE07). */
const assignInput: Exactly<
	InputOf<typeof Company.commands, "AssignPackage">,
	{ readonly package: EventIdBrand<"PackageRegistered">; readonly courier: EventIdBrand<"CourierOnboarded"> }
> = true
const assignment: Exactly<
	AnswerOf<(typeof Company.queries)[0]>,
	{
		readonly assignments: number
		readonly assignment: Option.Option<EventIdBrand<"PackageAssigned">>
		readonly courier: Option.Option<EventIdBrand<"CourierOnboarded">>
	}
> = true

describe("the company's requirements and queries (AE04)", () => {
	it("a requirement is named once, refuses as `otherwise` says and binds to its query's parameters", () => {
		expect(assignErrors).toBe(true)
		expect([assignInput, assignment]).toEqual([true, true])
		expect(PackageIsUnassigned.name).toBe("PackageIsUnassigned")
		expect(PackageIsUnassigned.metadata).toEqual({
			name: "PackageIsUnassigned",
			description: "PackageIsUnassigned",
			errorTypeName: "PackageAlreadyAssigned",
			defaultMessage: "This package is already assigned to a courier.",
		})
		expect(PackageIsUnassigned.over).toBe(CurrentAssignment)
		const pkg = "p-1" as EventIdBrand<"PackageRegistered">
		const bound = PackageIsUnassigned.for({ pkg })
		expect(bound).toMatchObject({ _tag: "BoundRequirement", params: { pkg } })
		expect(bound.requirement).toBe(PackageIsUnassigned)
		// @ts-expect-error -- a courier's id is not a package's
		PackageIsUnassigned.for({ pkg: "c-1" as EventIdBrand<"CourierOnboarded"> })
	})

	it("every query says what it answers", () => {
		for (const query of queries) expect(query.description).toMatch(/\.$/)
		expect(CurrentAssignment.description).toBe("Who a package is assigned to.")
	})
})
