/**
 * The fingerprints of the replicas' evolution fixture (`sync/revisions.ts`), pinned: a stored registry's
 * fingerprint is deployed state (a deploy's manifest, a device's recorded build), so writing its evolution
 * calls another way must describe it the same.
 */
import { Registry } from "causalog"
import { describe, expect, it } from "vitest"

import { after, before } from "../sync/revisions.js"

describe("the replicas' evolution fixture", () => {
	it("#505: the replicas' evolution fixture keeps its fingerprints", () => {
		// after: a revisePayload and a deprecate on before, recorded on main.
		expect(Registry.fingerprint(before)).toBe("bciqlnowgjrr3f3t7np2uamby65usecswhwor23mu5nfwx4wez3dkabq")
		expect(Registry.fingerprint(after)).toBe("bciqdupiase5h3lcd5l5r6dnh7rt7nhxbiiz2roksf76tgwlzsxlxgoi")
	})
})
