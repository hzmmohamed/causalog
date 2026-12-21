// The browser bundle's entry for the live demo's case in `test/browser.test.ts`: the network (`src/live/Network.ts`)
// seeded, a scan on Amira's phone while it is offline, then the reconnect, reported to a global the sandbox reads.
// Nothing here may need Node.
import { Effect, Logger, SubscriptionRef } from "effect"

import { Company, ScanPackage } from "../../src/Company.ts"
import { makeNetwork } from "../../src/live/Network.ts"
import { seed } from "../../src/live/Seed.ts"

const report = (globalThis as unknown as { report: (value: unknown) => void }).report

Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const network = yield* makeNetwork(Company, { tickMs: 0 })
			yield* seed(network)
			const dispatcherEvents = (yield* SubscriptionRef.get(network.state)).devices.dispatcher.events
			const find = (tag: string, label: string) => dispatcherEvents.find((e) => e.tag === tag && e.label.includes(label))!
			const scans = () =>
				Effect.map(SubscriptionRef.get(network.state), (s) => ({
					dispatcher: s.devices.dispatcher.events.filter((e) => e.tag === "PackageScanned").length,
					amiraWaiting: s.devices.amira.waiting,
					hub: s.hub.events.filter((e) => e.tag === "PackageScanned").length,
				}))
			const start = yield* scans()
			yield* network.setOnline("amira", false)
			const scanned = yield* network.run("amira", ScanPackage, {
				assignment: find("PackageAssigned", "0042").id,
				shift: find("ShiftStarted", "Amira").id,
				at: "Nasr City",
			})
			yield* network.sync("amira")
			const offline = yield* scans()
			yield* network.setOnline("amira", true)
			yield* network.sync("amira")
			yield* network.sync("dispatcher")
			const reconnected = yield* scans()
			return { start, scanned: scanned._tag, offline, reconnected }
		})
	).pipe(Effect.provide(Logger.layer([])))
).then(report, (error: unknown) => report({ error: String(error) }))
