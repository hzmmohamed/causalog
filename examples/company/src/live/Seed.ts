/**
 * The live demo's start: the Cairo East depot with two couriers, seven packages, five of them assigned, a shift
 * and a scan each, and a case about Amira's scan, all of it held by every device and the hub.
 */
import { Effect } from "effect"

import {
	AssignPackage,
	CourierOnboarded,
	DepotOpened,
	OpenCase,
	PackageRegistered,
	ScanPackage,
	ShiftStarted,
} from "../Company.ts"
import { atTime, date } from "../Day.ts"

import type { DeviceId, Network } from "./Network.ts"

/**
 * Brings `network` to the start of the demo, through the network's own commands and sync. `caseOpened: false`
 * leaves out the case, for a demo that opens it as its first step.
 */
export const seed = (network: Network, options: { readonly caseOpened?: boolean } = {}): Effect.Effect<void> =>
	Effect.gen(function* () {
		const caseOpened = options.caseOpened ?? true
		const ids: Record<string, string> = {}
		const call = (device: DeviceId, at: string, name: string, command: Parameters<Network["run"]>[1], input: (ids: Record<string, string>) => unknown, key?: string) =>
			network.run(device, command, input(ids)).pipe(
				atTime(at),
				Effect.map((result) => {
					if (result._tag !== "Done") throw new Error(`seed: ${name} did not run: ${JSON.stringify(result)}`)
					if (key !== undefined) ids[key] = Object.values(result.ids)[0]!
				})
			)
		const syncAll = Effect.forEach([...(["dispatcher", "amira", "omar"] as const), "dispatcher", "amira", "omar"] as const, network.sync, {
			discard: true,
		})

		yield* call("dispatcher", "07:00", "depot", DepotOpened, () => ({ name: "Cairo East", city: "Cairo" }), "depot")
		yield* call("dispatcher", "07:05", "Amira", CourierOnboarded, (i) => ({ depot: i["depot"], name: "Amira Hassan" }), "amira")
		yield* call("dispatcher", "07:06", "Omar", CourierOnboarded, (i) => ({ depot: i["depot"], name: "Omar Nabil" }), "omar")
		for (const n of [41, 42, 43, 44, 45, 46, 47]) {
			yield* call("dispatcher", `07:${30 + n - 41}`, `PKG-${n}`, PackageRegistered, () => ({ ref: `PKG-20261212-00${n}` }), `pkg${n}`)
		}
		const holder = (n: number) => (n === 44 || n === 47 ? "omar" : "amira")
		for (const n of [41, 42, 43, 44, 47]) {
			yield* call("dispatcher", "07:55", `assign ${n}`, AssignPackage, (i) => ({ package: i[`pkg${n}`], courier: i[holder(n)] }), `assign${n}`)
		}
		yield* syncAll
		yield* call("amira", "08:02", "Amira's shift", ShiftStarted, (i) => ({ courier: i["amira"], day: date, everySeconds: 30 }), "shiftAmira")
		yield* call("omar", "08:30", "Omar's shift", ShiftStarted, (i) => ({ courier: i["omar"], day: date, everySeconds: 30 }), "shiftOmar")
		yield* call("amira", "08:12", "scan 41", ScanPackage, (i) => ({ assignment: i["assign41"], shift: i["shiftAmira"], at: "Heliopolis hub" }), "scan41")
		yield* call("omar", "08:40", "scan 44", ScanPackage, (i) => ({ assignment: i["assign44"], shift: i["shiftOmar"], at: "Maadi depot gate" }), "scan44")
		yield* syncAll
		if (caseOpened) {
			yield* call("dispatcher", "11:02", "case", OpenCase, (i) => ({ about: i["scan41"], reason: "LATE" }))
			yield* syncAll
		}
	})
