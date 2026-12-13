/**
 * The hub's interim ports (SEC04, `docs/architecture/threat-model.md` §2–§3):
 * what a device may **receive**, and the **write relations** and **standing**
 * admission judges a device's events by, as functions the application
 * supplies until the policy derives them (A06, 0.4).
 *
 * ```ts
 * const hub = Sync.hub({
 *   admit: Admission.make(registry, {
 *     relations: { assignedCourier: (actor, assignment, asOf) => … },
 *     standing: (actor, asOf) => …,   // what the actor could read at `asOf`
 *   }),
 *   receive: (actor, selection) => …,
 * })
 * ```
 *
 * `asOf` is the hub position the device last acknowledged, from the hub's
 * ledger of devices (`DeviceLedger`): a position the hub issued, which the
 * device cannot forge. A revocation stored after it does not count against
 * what the device recorded before it could hear of it.
 *
 * What the hub evaluates in 0.2 before admission's own checks (SEC02): the
 * standing on every backlink of a pushed chain to an event the hub already
 * held, and `receive` on every event it serves. The relations are held for
 * those checks (`authoring: { device: { relation, at } }`, PR145).
 *
 * @module
 */
import { Effect } from "effect"

import type { Actor as LibraryActor, PersistedStorageError, Registry } from "causalog"
import type { Position, SealedEventRegistry } from "causalog/store"

/** What a hub function sees of a stored event: its id, tag and causal past. */
export interface ReadableNode {
	readonly id: string
	readonly tag: string
	readonly ancestors: ReadonlyArray<string>
}

/**
 * An actor's read standing at one position: the events it could read there.
 * `includes` answers for one held event.
 */
export interface Standing {
	readonly includes: (node: ReadableNode) => Effect.Effect<boolean, PersistedStorageError>
}

/** A {@link Standing} from a predicate over the event. */
export const standing = (includes: (node: ReadableNode) => boolean): Standing => ({
	includes: (node) => Effect.succeed(includes(node)),
})

/** The standing that includes every event. */
export const everything: Standing = standing(() => true)

/**
 * A write relation: whether it holds for `actor` at the event `anchor` (its
 * id), as of the position `asOf`.
 */
export type Relation<Actor> = (
	actor: Actor,
	anchor: string,
	asOf: Position
) => Effect.Effect<boolean, PersistedStorageError>

/** What the actor could read as of the position `asOf`. */
export type StandingOf<Actor> = (actor: Actor, asOf: Position) => Effect.Effect<Standing, PersistedStorageError>

/** The application's functions admission judges by, with the registry they are for. */
export interface Admission<Actor, Relations extends string = string> {
	readonly registry: SealedEventRegistry
	/**
	 * The descriptions of the published registry builds (`Registry.describe`
	 * of each build devices may run, as the deploys recorded them): a device's
	 * deprecated tags are judged by the build its recorded fingerprint names
	 * (`docs/architecture/evolution.md` §2, rule 4). The hub's own registry is
	 * always known; a fingerprint of no known build is judged to know every
	 * deprecation.
	 */
	readonly published: ReadonlyArray<Registry.RegistryDescription>
	readonly relations: { readonly [Name in Relations]: Relation<Actor> }
	readonly standing: StandingOf<Actor>
}

/**
 * Admission over the application's functions: the write relations by name
 * and the actor's standing, each of the caller's `Actor` (by default the
 * library's `Actor.Value`, as the authentication middleware provides it).
 */
export const make = <Actor = LibraryActor.Value, const Relations extends string = never>(
	registry: SealedEventRegistry,
	options: {
		readonly relations?: { readonly [Name in Relations]: Relation<Actor> }
		readonly standing: StandingOf<Actor>
		readonly published?: ReadonlyArray<Registry.RegistryDescription>
	}
): Admission<Actor, Relations> => ({
	registry,
	published: options.published ?? [],
	relations: options.relations ?? ({} as { readonly [Name in Relations]: Relation<Actor> }),
	standing: options.standing,
})

/**
 * Which RPC is serving: one event by id, a page of a selection, or the aliases
 * of the hub's history rewrites (ids only: whether the event an alias stands
 * for exists).
 */
export type ReceiveVia = "FetchEvent" | "FetchByFilter" | "FetchAliases"

/** The events the hub is about to serve to a device, and through which RPC. */
export interface ReceiveSelection {
	readonly via: ReceiveVia
	readonly nodes: ReadonlyArray<ReadableNode>
}

/**
 * What a device may receive: of the events about to be served, which the
 * actor may see, in order. An event it may not is answered as not found
 * (FetchEvent) or left out of the page (FetchByFilter).
 */
export type Receive<Actor> = (
	actor: Actor,
	selection: ReceiveSelection
) => Effect.Effect<ReadonlyArray<boolean>, PersistedStorageError>

/** The receive gate that serves every event. */
export const receiveAll: Receive<unknown> = (_actor, { nodes }) => Effect.succeed(nodes.map(() => true))
