// The live demo's network: a dispatcher console and two courier phones, each its own store, syncing through an
// in-page hub with the real sync path.
import { Effect, Fiber, Logger, Stream, SubscriptionRef } from "effect"
import { describe, expect, it } from "vitest"

import { AssignPackage, Company, OpenCase, ScanPackage } from "../src/Company.ts"
import { makeNetwork } from "../src/live/Network.ts"
import { seed } from "../src/live/Seed.ts"
import { timeline } from "../src/live/Views.ts"

import type { HubService } from "causalog/sync-ports"
import type { DeviceId, Network, NetworkState } from "../src/live/Network.ts"

type Options = Parameters<typeof makeNetwork>[1]

/** A network with the clock of the tests (no background sync), run to completion. */
const withNetwork = <A>(body: (network: Network) => Effect.Effect<A, unknown>, options: Options = { tickMs: 0 }) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const network = yield* makeNetwork(Company, options)
				return yield* body(network)
			})
		).pipe(Effect.provide(Logger.layer([])))
	)

const state = (network: Network): Effect.Effect<NetworkState> => SubscriptionRef.get(network.state)
const tags = (events: ReadonlyArray<{ readonly tag: string }>, tag: string) => events.filter((e) => e.tag === tag)

/** The ids of the seeded packages (by their `PKG-…-00NN` tail) and Amira's and Omar's assignments. */
const seeded = (network: Network) =>
	Effect.gen(function* () {
		const events = (yield* state(network)).devices.dispatcher.events
		const byLabel = (tag: string, label: string) => events.find((e) => e.tag === tag && e.label.includes(label))!
		return {
			assignment: (n: string) => byLabel("PackageAssigned", n).id,
			shift: (who: string) => byLabel("ShiftStarted", who).id,
			courier: (who: string) => byLabel("CourierOnboarded", who).id,
			pkg: (n: string) => events.find((e) => e.tag === "PackageRegistered" && e.label.endsWith(n))!.id,
		}
	})

const scan = (network: Network, device: DeviceId, assignment: string, shift: string, at: string) =>
	network.run(device, ScanPackage, { assignment, shift, at })

describe("the live demo's network", () => {
	it("seeds the mockup's start", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network)
				const s = yield* state(network)
				const ids = (events: ReadonlyArray<{ readonly id: string }>) => events.map((e) => e.id).sort()
				const reference = ids(s.devices.dispatcher.events)
				expect(ids(s.devices.amira.events)).toEqual(reference)
				expect(ids(s.devices.omar.events)).toEqual(reference)
				expect(ids(s.hub.events)).toEqual(reference)
				expect(s.hub.position).toBe(reference.length)
				const events = s.devices.dispatcher.events
				expect(tags(events, "PackageRegistered")).toHaveLength(7)
				expect(tags(events, "PackageAssigned")).toHaveLength(5)
				expect(tags(events, "PackageScanned")).toHaveLength(2)
				expect(tags(events, "CaseOpened")).toHaveLength(1)
				for (const device of Object.values(s.devices)) {
					expect(device.waiting).toBe(0)
					expect(device.events.every((e) => e.synced)).toBe(true)
				}
				expect(s.breaks).toEqual([])
			})
		)
	})

	it("keeps offline scans on the phone", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network)
				const k = yield* seeded(network)
				yield* network.setOnline("amira", false)
				const a = yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
				const b = yield* scan(network, "amira", k.assignment("0043"), k.shift("Amira"), "Nasr City")
				expect(a._tag).toBe("Done")
				expect(b._tag).toBe("Done")
				yield* network.sync("amira")
				const s = yield* state(network)
				expect(s.devices.amira.waiting).toBe(2)
				expect(s.devices.amira.online).toBe(false)
				expect(s.devices.amira.lastAction?.text).toBe("scanned PKG-0043")
				expect(tags(s.devices.dispatcher.events, "PackageScanned")).toHaveLength(2)
				expect(tags(s.devices.amira.events, "PackageScanned")).toHaveLength(4)
			})
		)
	})

	it("delivers them on reconnect", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network)
				const k = yield* seeded(network)
				yield* network.setOnline("amira", false)
				const a = yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
				const b = yield* scan(network, "amira", k.assignment("0043"), k.shift("Amira"), "Nasr City")
				yield* network.setOnline("amira", true)
				yield* network.sync("amira")
				yield* network.sync("dispatcher")
				const s = yield* state(network)
				const ids = [a, b].map((r) => (r._tag === "Done" ? Object.values(r.ids)[0]! : ""))
				for (const id of ids) {
					const event = s.devices.dispatcher.events.find((e) => e.id === id)
					expect(event?.synced).toBe(true)
					expect(event?.origin).toBe("amira")
				}
				expect(s.devices.amira.waiting).toBe(0)
				expect(s.devices.amira.lastReachedHub).toBeDefined()
			})
		)
	})

	it("refuses an online-only command offline", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network)
				const k = yield* seeded(network)
				yield* network.setOnline("dispatcher", false)
				const before = (yield* state(network)).devices.dispatcher.events.length
				const result = yield* network.run("dispatcher", AssignPackage, { package: k.pkg("0045"), courier: k.courier("Omar") })
				expect(result).toEqual({ _tag: "NeedsHub", command: "AssignPackage" })
				expect((yield* state(network)).devices.dispatcher.events).toHaveLength(before)
			})
		)
	})

	it("flushes a long offline spell", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network)
				const k = yield* seeded(network)
				const before = (yield* state(network)).hub.position
				yield* network.setOnline("amira", false)
				for (let i = 0; i < 20; i++) {
					yield* scan(network, "amira", k.assignment("0041"), k.shift("Amira"), `Stop ${i}`)
				}
				expect((yield* state(network)).devices.amira.waiting).toBe(20)
				yield* network.setOnline("amira", true)
				yield* network.sync("amira")
				const s = yield* state(network)
				expect(s.hub.position).toBe(before + 20)
				expect(s.devices.amira.waiting).toBe(0)
			})
		)
	})

	it("stops the old network on dispose", async () => {
		await withNetwork(
			(network) =>
				Effect.gen(function* () {
					yield* seed(network)
					const k = yield* seeded(network)
					yield* network.setOnline("amira", false)
					yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
					yield* network.dispose
					yield* network.setOnline("amira", true)
					const before = (yield* state(network)).hub.position
					yield* Effect.sleep("50 millis")
					expect((yield* state(network)).hub.position).toBe(before)
				}),
			{ tickMs: 10 }
		)
	})

	it("syncs online devices in the background", async () => {
		await withNetwork(
			(network) =>
				Effect.gen(function* () {
					yield* seed(network)
					const k = yield* seeded(network)
					yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
					yield* Effect.sleep("300 millis")
					expect((yield* state(network)).devices.amira.waiting).toBe(0)
				}),
			{ tickMs: 20 }
		)
	})

	it("shows a refused event", async () => {
		let refuse = false
		const refusing = (port: HubService): HubService => ({
			...port,
			submit: (chains) =>
				refuse
					? Effect.succeed({
							results: chains.map((chain) => ({
								chainId: chain.chainId,
								verdicts: chain.events.map((event) => ({ eventId: event.id, verdict: "refused" as const, reason: "Demo" })),
							})),
						})
					: port.submit(chains),
		})
		await withNetwork(
			(network) =>
				Effect.gen(function* () {
					yield* seed(network)
					const k = yield* seeded(network)
					refuse = true
					const result = yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
					yield* network.sync("amira")
					const id = result._tag === "Done" ? Object.values(result.ids)[0]! : ""
					const s = yield* state(network)
					expect(s.devices.amira.events.find((e) => e.id === id)?.verdict).toBe("refused")
					expect(s.devices.amira.waiting).toBe(0)
				}),
			{ tickMs: 0, wrap: { amira: refusing } }
		)
	})

	it("does not sync an offline device in the background", async () => {
		const attempts: Array<DeviceId> = []
		await withNetwork(
			(network) =>
				Effect.gen(function* () {
					yield* seed(network)
					const k = yield* seeded(network)
					yield* network.setOnline("amira", false)
					yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
					attempts.length = 0
					yield* Effect.sleep("300 millis")
					// Other devices went on syncing meanwhile; the offline one made no attempt.
					expect(attempts).toContain("omar")
					expect(attempts).not.toContain("amira")
					expect((yield* state(network)).devices.amira.waiting).toBe(1)
					// With every device offline no sync starts at all, and the state is not published again.
					yield* network.setOnline("dispatcher", false)
					yield* network.setOnline("omar", false)
					attempts.length = 0
					let published = 0
					const watcher = yield* Effect.forkChild(
						Stream.runForEach(SubscriptionRef.changes(network.state), () => Effect.sync(() => void published++))
					)
					yield* Effect.sleep("200 millis")
					yield* Fiber.interrupt(watcher)
					expect(attempts).toEqual([])
					expect(published).toBe(1)
				}),
			{ tickMs: 20, onSync: (device) => void attempts.push(device) }
		)
	})

	it("keeps syncing the other devices after one sync fails", async () => {
		let dieNext = false
		const dying = (port: HubService): HubService => ({
			...port,
			submit: (chains) => (dieNext ? ((dieNext = false), Effect.die("link broke")) : port.submit(chains)),
		})
		await withNetwork(
			(network) =>
				Effect.gen(function* () {
					yield* seed(network)
					const k = yield* seeded(network)
					dieNext = true
					yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
					yield* Effect.sleep("100 millis")
					expect(dieNext).toBe(false)
					yield* scan(network, "omar", k.assignment("0044"), k.shift("Omar"), "Maadi")
					yield* Effect.sleep("300 millis")
					const s = yield* state(network)
					expect(s.devices.omar.waiting).toBe(0)
					expect(s.devices.amira.waiting).toBe(0)
					expect(tags(s.hub.events, "PackageScanned")).toHaveLength(4)
				}),
			{ tickMs: 20, wrap: { amira: dying } }
		)
	})

	it("keeps one open case per scan when two online devices race to open it (safe model)", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network, { caseOpened: false })
				const s0 = yield* state(network)
				const scan44 = s0.devices.omar.events.find((e) => e.tag === "PackageScanned" && e.label.includes("Maadi"))!.id
				const a = yield* network.run("dispatcher", OpenCase, { about: scan44, reason: "LATE" })
				const b = yield* network.run("omar", OpenCase, { about: scan44, reason: "DAMAGED" })
				expect(a._tag).toBe("Done")
				expect(b._tag).toBe("Refused")
				for (const d of ["dispatcher", "omar", "amira", "dispatcher", "omar", "amira"] as const) yield* network.sync(d)
				const s = yield* state(network)
				expect(s.model).toBe("safe")
				expect(s.breaks).toEqual([])
			})
		)
	})

	it("stamps a visitor's command after the seed's day, whatever the real time", async () => {
		await withNetwork((network) =>
			Effect.gen(function* () {
				yield* seed(network)
				const k = yield* seeded(network)
				const result = yield* scan(network, "amira", k.assignment("0042"), k.shift("Amira"), "Nasr City")
				const id = result._tag === "Done" ? Object.values(result.ids)[0]! : ""
				const s = yield* state(network)
				const mine = s.devices.amira.events.find((e) => e.id === id)!
				const latestSeed = Math.max(...s.devices.dispatcher.events.filter((e) => e.id !== id).map((e) => Date.parse(e.occurredAt)))
				expect(Date.parse(mine.occurredAt)).toBeGreaterThan(latestSeed)
				expect(mine.time >= "11:05").toBe(true)
				expect((s.devices.amira.lastAction?.time ?? "") >= "11:05").toBe(true)
				const order = timeline(s).map((column) => column.id)
				expect(order.at(-1)).toBe(id)
			})
		)
	})
})
