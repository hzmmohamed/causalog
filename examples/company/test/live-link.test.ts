// The live demo's link: a device of its own store pushes to an in-page hub through the real sync path, and a gate
// can cut it off, even in the middle of a push.
import { Actor, Commands } from "causalog"
import { SyncQueue } from "causalog/sync-ports"
import { Context, Effect, Layer, Logger } from "effect"
import { SyncProtocol } from "@causalog/sync"
import { SyncClient } from "@causalog/sync/device"
import { SyncServer } from "@causalog/sync/hub"
import { describe, expect, it } from "vitest"

import { Company, PackageRegistered, courier } from "../src/Company.ts"
import { deviceLayer, hubLayer } from "../src/live/Link.ts"

import type { HubService } from "causalog/sync-ports"

const origin = "phone-amira"

/** One hub and one device, run to completion with the hub's per-fetch INFO lines left out. */
const withDevice = <A>(
	online: () => boolean,
	body: (tools: {
		readonly write: (...refs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>
		readonly drain: (batchSize?: number) => Effect.Effect<SyncClient.DrainResult>
		readonly pending: Effect.Effect<ReadonlyArray<string>>
		readonly hubHolds: (ids: ReadonlyArray<string>) => Effect.Effect<boolean>
	}) => Effect.Effect<A, unknown, never>,
	wrap?: (port: HubService) => HubService
) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const hub = yield* Layer.build(Layer.fresh(hubLayer(Company)))
				const device = yield* Layer.build(
					Layer.fresh(deviceLayer(Company, origin, online, wrap)).pipe(Layer.provide(Layer.succeedContext(hub)))
				)
				const onDevice = <X, E>(effect: Effect.Effect<X, E, any>) =>
					effect.pipe(Effect.provide(device as Context.Context<any>)) as Effect.Effect<X, E>
				const write = (...refs: ReadonlyArray<string>) =>
					onDevice(
						Effect.forEach(refs, (ref) =>
							Commands.run(PackageRegistered, { ref }).pipe(Effect.map((result) => String(result.ids.packageRegistered)))
						).pipe(Actor.provide(courier("Amira")), Effect.orDie)
					)
				return yield* body({
					write,
					drain: (batchSize = 16) =>
						onDevice(
							SyncClient.drainPending({
								batchSize,
								maxEventsPerBatch: 256,
								deadline: Number.POSITIVE_INFINITY,
								handshake: SyncProtocol.handshakeRequest(Company.registry, origin),
							})
						),
					pending: onDevice(
						Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains(origin)).pipe(
							Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => String(event.id))))
						, Effect.orDie)
					),
					hubHolds: (ids) =>
						Effect.provide(
							Effect.flatMap(SyncServer.SyncServer, (server) => server.holdsAll(ids)),
							hub as Context.Context<SyncServer.SyncServer>
						),
				})
			})
		).pipe(Effect.provide(Logger.layer([])))
	)

describe("a device of the live demo", () => {
	it("pushes a device's events to the hub when online", async () => {
		await withDevice(
			() => true,
			({ write, drain, hubHolds }) =>
				Effect.gen(function* () {
					const [id] = yield* write("PKG-1")
					expect((yield* drain()).stoppedBy).toBe("DONE")
					expect(yield* hubHolds([id!])).toBe(true)
				})
		)
	})

	it("reports the hub unreachable while offline", async () => {
		await withDevice(
			() => false,
			({ write, drain, hubHolds, pending }) =>
				Effect.gen(function* () {
					const [id] = yield* write("PKG-1")
					expect((yield* drain()).stoppedBy).toBe("UNREACHABLE")
					expect(yield* hubHolds([id!])).toBe(false)
					expect(yield* pending).toContain(id)
				})
		)
	})

	it("flushes after reconnecting", async () => {
		let online = false
		await withDevice(
			() => online,
			({ write, drain, hubHolds }) =>
				Effect.gen(function* () {
					const [id] = yield* write("PKG-1")
					expect((yield* drain()).stoppedBy).toBe("UNREACHABLE")
					online = true
					expect((yield* drain()).stoppedBy).toBe("DONE")
					expect(yield* hubHolds([id!])).toBe(true)
				})
		)
	})

	it("ends cleanly when cut mid-push", async () => {
		let online = true
		let submits = 0
		await withDevice(
			() => online,
			({ write, drain, hubHolds, pending }) =>
				Effect.gen(function* () {
					const ids = yield* write(...Array.from({ length: 40 }, (_, i) => `PKG-${i}`))
					const cut = yield* drain(5)
					expect(submits).toBeGreaterThanOrEqual(1)
					expect(cut.stoppedBy).toBe("UNREACHABLE")
					// Whatever the device marks synced is on the hub; the rest is still pending.
					const stillPending = new Set(yield* pending)
					const synced = ids.filter((id) => !stillPending.has(id))
					expect(synced.length).toBeGreaterThan(0)
					expect(stillPending.size).toBeGreaterThan(0)
					expect(yield* hubHolds(synced)).toBe(true)
					expect(yield* hubHolds([...stillPending])).toBe(false)
					// Back online, the rest follows.
					online = true
					expect((yield* drain(5)).stoppedBy).toBe("DONE")
					expect(yield* hubHolds(ids)).toBe(true)
				})
		,
			(port) => ({
				...port,
				submit: (chains) =>
					Effect.tap(port.submit(chains), () =>
						Effect.sync(() => {
							// The link drops after the first answered submit only.
							if (submits++ === 0) online = false
						})
					),
			})
		)
	})
})
