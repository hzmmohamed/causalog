/**
 * What a device may **receive** from the hub (`docs/architecture/threat-model.md`
 * §2): the hub's `receive` option, as a predicate over each event it is about
 * to serve.
 *
 * ```ts
 * import { BackupSafe, Receive, Sync } from "@causalog/sync/hub"
 * import type { Actor } from "causalog"
 * import type { Admission } from "@causalog/sync/hub"
 *
 * declare const admit: Admission.Admission<Actor.Value>
 *
 * export const hub = Sync.layerHub({
 *   admit,
 *   receive: Receive.where((_actor, node) => node.tag !== "MemberRegistered"),
 *   backupSafe: BackupSafe.behind({ events: 10_000 }),
 * })
 * ```
 *
 * `Receive.everything` serves every event. A gate that reads the store is
 * written as a {@link Receive} function of its own.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect } from "effect"

import type { StorageFailure } from "causalog"
import type { ReadableNode } from "./Admission.js"

/**
 * Which RPC is serving: one event by id, a page of a selection, or the aliases
 * of the hub's history rewrites (ids only: whether the event an alias stands
 * for exists).
 *
 * @since 0.1.0
 * @experimental
 */
export type ReceiveVia = "FetchEvent" | "FetchByFilter" | "FetchAliases"

/**
 * The events the hub is about to serve to a device, and through which RPC.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ReceiveSelection {
	readonly via: ReceiveVia
	readonly nodes: ReadonlyArray<ReadableNode>
}

/**
 * What a device may receive: of the events about to be served, which the
 * actor may see, in order. An event it may not is answered as not found
 * (FetchEvent) or left out of the page (FetchByFilter).
 *
 * @since 0.1.0
 * @experimental
 */
export type Receive<Actor> = (
	actor: Actor,
	selection: ReceiveSelection
) => Effect.Effect<ReadonlyArray<boolean>, StorageFailure>

/**
 * The receive gate that serves an event when `predicate` holds for the actor,
 * the event and the RPC serving it.
 *
 * **Example** (Devices that never receive the member register)
 *
 * ```ts
 * import { Receive } from "@causalog/sync/hub"
 * import type { Actor } from "causalog"
 *
 * export const receive = Receive.where((_actor: Actor.Value, node) => node.tag !== "MemberRegistered")
 * // Receive<Actor.Value>: the hub's `receive`
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const where =
	<Actor>(predicate: (actor: Actor, node: ReadableNode, via: ReceiveVia) => boolean): Receive<Actor> =>
	(actor, { via, nodes }) =>
		Effect.sync(() => nodes.map((node) => predicate(actor, node, via)))

/**
 * The receive gate that serves every event.
 *
 * **Example** (A hub that serves every event to every device)
 *
 * ```ts
 * import { BackupSafe, Receive, Sync } from "@causalog/sync/hub"
 * import type { Actor } from "causalog"
 * import type { Admission } from "@causalog/sync/hub"
 *
 * declare const admit: Admission.Admission<Actor.Value>
 *
 * export const hub = Sync.layerHub({ admit, receive: Receive.everything, backupSafe: BackupSafe.behind({ events: 10_000 }) })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const everything: Receive<unknown> = (_actor, { nodes }) => Effect.succeed(nodes.map(() => true))
