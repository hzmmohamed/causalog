/**
 * The live demo as a page drives it: a network on the safe model (`Company`) or the unsafe one (`OfflineCases`),
 * seeded, syncing in the background, with every change of its state handed to a callback. Plain promises, so a
 * page runs it without Effect of its own.
 */
import { Effect, Exit, Logger, Scope, Stream, SubscriptionRef } from "effect"

import { Company } from "../Company.ts"
import { makeNetwork } from "./Network.ts"
import { seed } from "./Seed.ts"

import type { AnyModel } from "./Link.ts"
import type { DeviceId, Network, NetworkState, RunResult } from "./Network.ts"

/** A command of the model, by name. */
export type CommandName = keyof typeof Company.commands

export interface Session {
	readonly model: "safe" | "unsafe"
	/** Runs the model's command `name` on `device`; see `Network.run`. */
	readonly run: (device: DeviceId, name: CommandName, input: unknown) => Promise<RunResult>
	readonly setOnline: (device: DeviceId, online: boolean) => Promise<void>
	/** Pushes what `device` waits to send, then pulls what the hub holds. */
	readonly sync: (device: DeviceId) => Promise<void>
	/** Whether `name` runs only while the device reaches the hub (`offline: false` in the model). */
	readonly needsHub: (name: CommandName) => boolean
	/** Stops the background sync and the state updates; the session is done. */
	readonly close: () => Promise<void>
}

export interface SessionOptions {
	/** The model with `OpenCase` decided offline, seeded without the case, so two devices can each open one. */
	readonly unsafe?: boolean
	/** How often each online device syncs by itself, in ms. Default 1000. */
	readonly tickMs?: number
}

const quiet = Logger.layer([])

/** Builds, seeds and starts a network; `onState` receives its state now and on every change. */
export const startSession = async (onState: (state: NetworkState) => void, options: SessionOptions = {}): Promise<Session> => {
	const unsafe = options.unsafe ?? false
	const model: AnyModel = unsafe ? (await import("../Checks.ts")).OfflineCases : Company
	const scope = Scope.makeUnsafe()
	const inScope = <A>(effect: Effect.Effect<A, never, Scope.Scope>) =>
		Effect.runPromise(effect.pipe(Scope.provide(scope), Effect.provide(quiet)))
	const closeScope = () => Effect.runPromise(Scope.close(scope, Exit.void))
	let network: Network
	try {
		network = await inScope(
			Effect.gen(function* () {
				const network = yield* makeNetwork(model, { tickMs: options.tickMs ?? 1000 })
				yield* seed(network, { caseOpened: !unsafe })
				return network
			})
		)
		onState(await Effect.runPromise(SubscriptionRef.get(network.state)))
		await inScope(
			Effect.forkIn(
				Stream.runForEach(SubscriptionRef.changes(network.state), (state) => Effect.sync(() => onState(state))),
				scope
			)
		)
	} catch (error) {
		// A start that fails part-way leaves nothing running: the hub, the devices and the background sync go.
		await closeScope()
		throw error
	}
	const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect.pipe(Effect.provide(quiet)))
	let closed = false
	return {
		model: unsafe ? "unsafe" : "safe",
		run: (device, name, input) =>
			run(network.run(device, (model.commands as Record<CommandName, Parameters<typeof network.run>[1]>)[name], input)),
		setOnline: (device, online) => run(network.setOnline(device, online)),
		sync: (device) => run(network.sync(device)),
		needsHub: (name) => (model.commands as Record<CommandName, { metadata: { offline: boolean } }>)[name].metadata.offline === false,
		close: async () => {
			if (closed) return
			closed = true
			try {
				await run(network.dispose)
			} finally {
				await closeScope()
			}
		},
	}
}
