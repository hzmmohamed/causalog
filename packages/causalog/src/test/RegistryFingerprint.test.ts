/**
 * The fingerprint of the registry every store's evolution tests read (`registryEvolutionFixtures.ts`), pinned:
 * a stored registry's fingerprint is deployed state (a deploy's manifest, a device's recorded build), so
 * writing its evolution calls another way must describe it the same.
 */
import { describe, expect, it } from "vitest"

import * as Registry from "../Registry.js"
import { registry } from "./registryEvolutionFixtures.js"

describe("the evolution fixtures' fingerprint", () => {
	it("#505: the evolution fixtures keep their fingerprint", () => {
		// Three addBacklink calls and a deprecate on base, recorded on main.
		expect(Registry.fingerprint(registry)).toBe("bciqe7hffen7piyb43sp5g4u77g4grf5gfqpfbekgttun55utkq2laui")
	})
})
