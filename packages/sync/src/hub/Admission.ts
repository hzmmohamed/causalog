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
 * **Verdicts** (SEC02, `threat-model.md` §3) are per event: {@link judge}
 * runs a list of {@link Check}s over a pushed chain's events in order; the
 * first check that settles an event gives its verdict (`admitted`,
 * `quarantined` or `refused`), and an event none settles is admitted. An
 * event whose parent earlier in the chain was not admitted follows it. The
 * hub runs its own checks first (canonical form, content address, authoring
 * class and author (I05), already held, parents held, then the standing on
 * every backlink to an event it already held),
 * then the application's `checks`; it stores the admitted events, holds the
 * quarantined ones in its quarantine (`Quarantine`) and refuses the rest.
 * The relations are held for the write-relation check
 * (`authoring: { device: { relation, at } }`, PR145).
 *
 * @module
 */
import { Effect } from "effect"

import type { Actor as LibraryActor, PersistedStorageError, Registry } from "causalog"
import type { ChainError } from "causalog/internal"
import type { DateTime } from "effect"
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

// ============================================================================
// Verdicts (SEC02)
// ============================================================================

/**
 * What admission decided for one pushed event: stored (`Admitted`), held
 * apart until a hub command accepts or rejects it (`Quarantined`), or not
 * stored (`Refused`), each with why. A refusal by one of the hub's own
 * checks carries the chain error it answers with.
 */
export type Verdict =
	| { readonly _tag: "Admitted" }
	| { readonly _tag: "Quarantined"; readonly reason: string }
	| {
			readonly _tag: "Refused"
			readonly reason: string
			readonly error?: ChainError | undefined
			/** The refused parent in another chain of the submission this event follows. */
			readonly follows?: string | undefined
	  }

/** The verdict that stores the event. */
export const admitted: Verdict = { _tag: "Admitted" }

/** The verdict that holds the event in the hub's quarantine, for `reason`. */
export const quarantined = (reason: string): Verdict => ({ _tag: "Quarantined", reason })

/** The verdict that refuses the event, for `reason`. */
export const refused = (reason: string, error?: ChainError): Verdict => ({ _tag: "Refused", reason, error })

/** A pushed event as admission's checks see it: its content, and where it sits in its chain. */
export interface SubmittedEvent {
	readonly id: string
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: { readonly [key: string]: string }
	readonly occurredAt: DateTime.Utc
	readonly rev?: number | undefined
	readonly chainId: string
	/** Its index in the chain. */
	readonly index: number
}

/**
 * What a check judges an event in: the authenticated `actor`, the pushing
 * device's `origin`, the position `asOf` the device is judged as of (its
 * last acknowledged one) and the ids of every event of the submission.
 */
export interface CheckContext<Actor> {
	readonly actor: Actor
	readonly origin: string
	readonly asOf: Position
	readonly submitted: ReadonlySet<string>
}

/**
 * One admission check: a verdict settles the event (later checks do not
 * run); `undefined` passes it on to the next check. A failure is the hub's
 * own (a read it could not make): the chain is answered retryable.
 */
export type Check<Actor> = (
	event: SubmittedEvent,
	context: CheckContext<Actor>
) => Effect.Effect<Verdict | undefined, PersistedStorageError>

/**
 * The verdicts of a chain's events, in order, by `checks` (see the module's
 * comment). An event's descendants in the submission follow it: an event
 * with a parent earlier in `events` that was refused is refused with it (the
 * same verdict), and with a refused parent in another chain of the
 * submission (`earlier`, the verdicts of the chains judged before) is
 * refused naming it; one with a quarantined parent is quarantined, naming
 * the parent. Checks do not run on a follower.
 */
export const judge = <Actor>(
	checks: ReadonlyArray<Check<Actor>>,
	events: ReadonlyArray<SubmittedEvent>,
	context: CheckContext<Actor>,
	earlier: ReadonlyMap<string, Verdict> = new Map()
): Effect.Effect<ReadonlyArray<Verdict>, PersistedStorageError> =>
	Effect.gen(function* () {
		const byId = new Map<string, Verdict>()
		const verdicts: Array<Verdict> = []
		for (const event of events) {
			const parents = Object.values(event.backlinks).flatMap((id) => {
				const inChain = byId.get(id)
				const verdict = inChain ?? earlier.get(id)
				return verdict === undefined || verdict._tag === "Admitted" ? [] : [{ id, verdict, inChain: inChain !== undefined }]
			})
			const refusedParent = parents.find((p) => p.verdict._tag === "Refused")
			const quarantinedParent = parents.find((p) => p.verdict._tag === "Quarantined")
			let verdict: Verdict | undefined =
				refusedParent !== undefined
					? refusedParent.inChain
						? refusedParent.verdict
						: { _tag: "Refused", reason: refusedParent.verdict.reason, follows: refusedParent.id }
					: quarantinedParent !== undefined
						? quarantined(parentQuarantined(quarantinedParent.id))
						: undefined
			for (const check of checks) {
				if (verdict !== undefined) break
				verdict = yield* check(event, context)
			}
			const settled = verdict ?? admitted
			byId.set(event.id, settled)
			verdicts.push(settled)
		}
		return verdicts
	})

/** The reason an event is quarantined with when it backlinks a quarantined event. */
export const parentQuarantined = (parentId: string): string => `parent ${parentId} is quarantined`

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
	/** The application's own checks, run after the hub's (see the module's comment). */
	readonly checks: ReadonlyArray<Check<Actor>>
}

/**
 * Admission over the application's functions: the write relations by name,
 * the actor's standing and any checks of its own, each of the caller's
 * `Actor` (by default the library's `Actor.Value`, as the authentication
 * middleware provides it).
 */
export const make = <Actor = LibraryActor.Value, const Relations extends string = never>(
	registry: SealedEventRegistry,
	options: {
		readonly relations?: { readonly [Name in Relations]: Relation<Actor> }
		readonly standing: StandingOf<Actor>
		readonly checks?: ReadonlyArray<Check<Actor>>
		readonly published?: ReadonlyArray<Registry.RegistryDescription>
	}
): Admission<Actor, Relations> => ({
	registry,
	published: options.published ?? [],
	relations: options.relations ?? ({} as { readonly [Name in Relations]: Relation<Actor> }),
	standing: options.standing,
	checks: options.checks ?? [],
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
