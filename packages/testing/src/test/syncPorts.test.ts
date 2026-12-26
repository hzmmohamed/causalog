import { describe, expect, it } from "vitest"

// The core's own sync ports, by relative path: a test, never published.
import * as Core from "../../../causalog/src/SyncPorts.js"
import * as CoreErrors from "../../../causalog/src/StoreErrors.js"
import { stored } from "../internal/fixtures.js"
import { EventNotFound, Hub, SyncInbox, SyncQueue, SyncStatus, SyncWatermark } from "../internal/syncPorts.js"

// The keys this package declares (T47) must reach the slots the core's store layers fill.
describe("the sync ports owned by @causalog/testing", () => {
	it("use the core's service keys", () => {
		expect(SyncQueue.key).toBe(Core.SyncQueue.key)
		expect(SyncInbox.key).toBe(Core.SyncInbox.key)
		expect(SyncStatus.key).toBe(Core.SyncStatus.key)
		expect(SyncWatermark.key).toBe(Core.SyncWatermark.key)
		expect(Hub.key).toBe(Core.Hub.key)
	})

	it("fail with the core's not-found tag", () => {
		const { id } = stored("Thing", { name: "x" }, {})
		const ours = new EventNotFound({ id })
		const core = new CoreErrors.EventNotFound({ id })
		expect(ours._tag).toBe(core._tag)
		expect({ ...ours }).toEqual({ ...core })
	})
})
