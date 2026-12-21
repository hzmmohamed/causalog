// The live demo finds the rules a merge breaks: the safe model keeps cases online, the unsafe one lets two
// devices each open a case about one scan.
import { Effect, Logger, SubscriptionRef } from "effect"
import { describe, expect, it } from "vitest"

import { OfflineCases } from "../src/Checks.ts"
import { Company, OpenCase } from "../src/Company.ts"
import { makeNetwork } from "../src/live/Network.ts"
import { seed } from "../src/live/Seed.ts"

import type { AnyModel } from "../src/live/Link.ts"
import type { DeviceId, Network } from "../src/live/Network.ts"

const withNetwork = <A>(model: AnyModel, body: (network: Network) => Effect.Effect<A, unknown>) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const network = yield* makeNetwork(model, { tickMs: 0 })
				return yield* body(network)
			})
		).pipe(Effect.provide(Logger.layer([])))
	)

const state = (network: Network) => SubscriptionRef.get(network.state)

/** The id of the scan of package 0041. */
const scan0041 = (network: Network) =>
	Effect.map(state(network), (s) => s.devices.dispatcher.events.find((e) => e.tag === "PackageScanned" && e.label === "Heliopolis hub")!.id)

/** Both devices open a case about the scan while offline, then reconnect in `order` and everything syncs. */
const bothOpen = (network: Network, order: ReadonlyArray<DeviceId>) =>
	Effect.gen(function* () {
		yield* seed(network, { caseOpened: false })
		const about = yield* scan0041(network)
		yield* network.setOnline("dispatcher", false)
		yield* network.setOnline("amira", false)
		const a = yield* network.run("dispatcher", OfflineCases.commands.OpenCase, { about, reason: "LATE" })
		const b = yield* network.run("amira", OfflineCases.commands.OpenCase, { about, reason: "DAMAGED" })
		expect([a._tag, b._tag]).toEqual(["Done", "Done"])
		for (const device of order) yield* network.setOnline(device, true)
		for (const device of [...order, ...order, "omar" as const, "dispatcher" as const, "amira" as const]) yield* network.sync(device)
		return about
	})

describe("rules the merge breaks", () => {
	it("the safe model keeps cases online", async () => {
		await withNetwork(Company, (network) =>
			Effect.gen(function* () {
				yield* seed(network, { caseOpened: false })
				const about = yield* scan0041(network)
				yield* network.setOnline("amira", false)
				const result = yield* network.run("amira", OpenCase, { about, reason: "DAMAGED" })
				expect(result._tag).toBe("NeedsHub")
				expect((yield* state(network)).breaks).toEqual([])
			})
		)
	})

	it("the unsafe model breaks OneOpenCasePerScan", async () => {
		await withNetwork(OfflineCases, (network) =>
			Effect.gen(function* () {
				const about = yield* bothOpen(network, ["dispatcher", "amira"])
				const s = yield* state(network)
				expect(s.breaks).toHaveLength(1)
				expect(s.devices.dispatcher.lastAction?.text).toBe("opened a case about PKG-0041")
				expect(s.devices.amira.lastAction?.text).toBe("flagged PKG-0041")
				const [broken] = s.breaks
				expect(broken!.rule).toBe("OneOpenCasePerScan")
				expect(broken!.about).toBe(about)
				expect(broken!.events.map((e) => e.origin).sort()).toEqual(["amira", "dispatcher"])
				const cases = s.hub.events.filter((e) => e.tag === "CaseOpened").map((e) => e.id)
				expect(broken!.events.map((e) => e.id).sort()).toEqual(cases.sort())
			})
		)
	})

	it("converges whichever side reconnects first", async () => {
		const run = (order: ReadonlyArray<DeviceId>) =>
			withNetwork(OfflineCases, (network) =>
				Effect.gen(function* () {
					yield* bothOpen(network, order)
					return yield* state(network)
				})
			)
		const first = await run(["dispatcher", "amira"])
		const second = await run(["amira", "dispatcher"])
		for (const s of [first, second]) {
			const hub = s.hub.events.map((e) => e.id).sort()
			for (const device of Object.values(s.devices)) expect(device.events.map((e) => e.id).sort()).toEqual(hub)
			expect(s.breaks).toHaveLength(1)
			expect(s.breaks[0]!.rule).toBe("OneOpenCasePerScan")
			expect(s.breaks[0]!.events.map((e) => e.origin).sort()).toEqual(["amira", "dispatcher"])
		}
	})
})
