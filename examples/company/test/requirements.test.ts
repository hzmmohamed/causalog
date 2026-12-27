// The company's requirements are named once and say how they refuse (AE04): the error name `refuse` is given stays a
// literal in the type, so it is the command's error; `.for(params)` binds a requirement to its query's parameters.
// Its queries carry their description in a field, which the Api shows (OpenAPI operation, MCP tool).
import { Effect } from "effect"
import type { Option } from "effect"
import { Actor, Commands } from "causalog"
import type { AnswerOf, ErrorsOf, InputOf } from "causalog"
import { Memory } from "causalog/memory"
import { describe, expect, it } from "vitest"

import {
	company,
	Company,
	CourierOnboarded,
	CurrentAssignment,
	DepotOpened,
	PackageIsUnassigned,
	PackageRegistered,
	queries,
} from "../src/Company.ts"
import type { AssignmentId, CourierId, PackageId } from "../src/Company.ts"

type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/** Compiles only while `AssignPackage` refuses with exactly `PackageAlreadyAssigned`. */
const assignErrors: Exactly<ErrorsOf<typeof Company.commands, "AssignPackage">, "PackageAlreadyAssigned"> = true

/** The model built from lists keeps each command's input and each query's answer by name, one level down (AE07). */
const assignInput: Exactly<
	InputOf<typeof Company.commands, "AssignPackage">,
	{ readonly package: PackageId; readonly courier: CourierId }
> = true
const assignment: Exactly<
	AnswerOf<(typeof Company.queries)[0]>,
	{
		readonly assignments: number
		readonly assignment: Option.Option<AssignmentId>
		readonly courier: Option.Option<CourierId>
	}
> = true

describe("the company's requirements and queries (AE04)", () => {
	it("a requirement is named once, refuses as `otherwise` says and binds to its query's parameters", async () => {
		expect(assignErrors).toBe(true)
		expect([assignInput, assignment]).toEqual([true, true])
		expect(PackageIsUnassigned.name).toBe("PackageIsUnassigned")
		expect(PackageIsUnassigned.metadata).toMatchObject({ name: "PackageIsUnassigned", description: "PackageIsUnassigned", or: [] })
		const { tag, defaultMessage } = PackageIsUnassigned.metadata.otherwise
		expect({ tag, defaultMessage }).toEqual({
			tag: "PackageAlreadyAssigned",
			defaultMessage: "This package is already assigned to a courier.",
		})
		expect(PackageIsUnassigned.over).toBe(CurrentAssignment)
		// The ids come from the commands that recorded them: no cast.
		const { pkg, courier } = await Effect.runPromise(
			Effect.gen(function* () {
				const pkg = (yield* Commands.run(PackageRegistered, { ref: "p-1" })).ids.packageRegistered
				const depot = (yield* Commands.run(DepotOpened, { name: "Cairo East", city: "Cairo" })).ids.depotOpened
				const courier = (yield* Commands.run(CourierOnboarded, { name: "Amira", depot })).ids.courierOnboarded
				return { pkg, courier }
			}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(company)))
		)
		const bound = PackageIsUnassigned.for({ pkg })
		expect(bound).toMatchObject({ _tag: "BoundRequirement", params: { pkg } })
		expect(bound.requirement).toBe(PackageIsUnassigned)
		// @ts-expect-error -- a courier's id is not a package's
		PackageIsUnassigned.for({ pkg: courier })
	})

	it("every query says what it answers", () => {
		for (const query of queries) expect(query.description).toMatch(/\.$/)
		expect(CurrentAssignment.description).toBe("Who a package is assigned to.")
	})
})
