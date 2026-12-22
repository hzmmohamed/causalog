/**
 * The live demo's network: one hub, and devices that each keep their own store and reach the hub through a
 * switchable link. Events move only through the real sync path (`@causalog/sync`): a device pushes what it has
 * pending, the hub admits it.
 */
import { Authentication } from "causalog"
import { Memory } from "causalog/memory"
import { Hub } from "causalog/sync-ports"
import { Effect, Layer } from "effect"
import { RpcTest } from "effect/rpc"
import { Kv, ListenableKeyValueStore } from "@causalog/kv"
import { SyncHub, SyncRpc, SyncRpcMiddleware } from "@causalog/sync"
import { PushScheduler } from "@causalog/sync/device"
import { BackupSafe, SyncRpcServer, SyncServer } from "@causalog/sync/hub"

import { gated } from "./Gate.ts"

import type { HubService } from "causalog/sync-ports"
import type { OfflineCases } from "../Checks.ts"
import type { Company } from "../Company.ts"

/** The company, or the company with `OpenCase` decided offline (the demo's last step). */
export type AnyModel = typeof Company | typeof OfflineCases

/**
 * `registry` with every tag authored by devices. The demo's phones are trusted to write every tag, unlike the
 * company's Worker, whose tags the hub alone authors.
 */
const deviceAuthored = <R extends { readonly events: Readonly<Record<string, { readonly authoring?: string }>> }>(registry: R): R =>
	Object.freeze({
		events: Object.freeze(
			Object.fromEntries(
				Object.entries(registry.events).map(([tag, definition]) => [
					tag,
					definition.authoring === "device" ? definition : Object.freeze({ ...definition, authoring: "device" as const }),
				])
			)
		),
	}) as unknown as R

/** The one token every device of the demo presents; the hub is trusted and judges no caller. */
const token = "demo-device"

/**
 * The hub: its store, the `SyncServer` over it (trusted: it admits by structure and serves every event), the
 * sync RPC handlers, and what an in-process RPC client needs to call them.
 */
export const hubLayer = (model: AnyModel) =>
	SyncRpcServer.EventSyncHandlers.pipe(
		Layer.provideMerge(SyncServer.layerTrusted({ backupSafe: BackupSafe.atHead })),
		Layer.provideMerge(Memory.layer(deviceAuthored(model.registry))),
		// Every sync RPC is authenticated through the core's Authentication port.
		Layer.provideMerge(
			SyncRpcMiddleware.syncAuthentication().pipe(
				Layer.provide(Authentication.layer(Authentication.test({ [token]: { subject: "demo" } })))
			)
		),
		// The device's side of the middlewares: its credential and its protocol version.
		Layer.provideMerge(SyncRpcMiddleware.syncBearerClient(token)),
		Layer.provideMerge(SyncRpcMiddleware.SyncProtocolClient)
	)

/**
 * A device named `origin`: its own store (a key-value store in memory), its push scheduler and its port to the
 * hub, closed while `online()` is false. `wrap` puts a layer of the caller's own on the port, between the link
 * and the switch's far side (for a test that cuts or counts calls).
 */
export const deviceLayer = (
	model: AnyModel,
	origin: string,
	online: () => boolean,
	wrap: (port: HubService) => HubService = (port) => port
) =>
	Layer.mergeAll(
		PushScheduler.PushSchedulerLive(origin),
		Layer.effect(
			Hub,
			Effect.map(RpcTest.makeClient(SyncRpc.EventSyncRpcs), (client) => gated(wrap(SyncHub.rpc(client, { origin })), online))
		)
	).pipe(Layer.provideMerge(Kv.layer(model.registry, { store: ListenableKeyValueStore.memory() })))
