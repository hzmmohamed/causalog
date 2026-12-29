/**
 * The hub's interim ports (`docs/architecture/threat-model.md` §2–§3):
 * what a device may **receive**, and the **write relations** and **standing**
 * admission judges a device's events by, as functions the application
 * supplies until the policy derives them (0.4).
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { Registry } from "causalog"
 * import { Admission, BackupSafe, Receive, Sync } from "@causalog/sync/hub"
 *
 * const couriers = Registry.define({
 *   Fleet: {
 *     Assigned: { payload: { courier: S.String }, oneFactPer: "occurrence" },
 *     Scanned: {
 *       payload: { barcode: S.String },
 *       backlinks: { assignment: "Assigned" },
 *       oneFactPer: "occurrence",
 *       authoring: { device: { relation: "assignedCourier", at: "assignment" } },
 *     },
 *   },
 * })
 * declare const isAssigned: Admission.Relation<unknown>
 *
 * export const hub = Sync.layerHub({
 *   admit: Admission.make(couriers, {
 *     relations: { assignedCourier: (actor, assignment, asOf) => isAssigned(actor, assignment, asOf) },
 *     standing: (_actor, _asOf) => Effect.succeed(Admission.everything), // what the actor could read at `asOf`
 *   }),
 *   receive: Receive.where((_actor, node) => node.tag !== "Assigned"),
 *   backupSafe: BackupSafe.behind({ events: 10_000 }),
 * })
 * ```
 *
 * `relations` is typed from the registry: it names exactly the write
 * relations its `"device"` tags declare, and each relation's `anchor` is the
 * id of the tag the declaring tag's `at` backlink names.
 *
 * `asOf` is the hub position the device last acknowledged, from the hub's
 * ledger of devices (`DeviceLedger`): a position the hub issued, which the
 * device cannot forge. A revocation stored after it does not count against
 * what the device recorded before it could hear of it.
 *
 * **Verdicts** (`threat-model.md` §3) are per event: {@link judge}
 * runs a list of {@link Check}s over a pushed chain's events in order; the
 * first check that settles an event gives its verdict (`admitted`,
 * `quarantined` or `refused`), and an event none settles is admitted. An
 * event whose parent earlier in the chain was not admitted follows it. The
 * hub runs its own checks first (canonical form, content address, authoring
 * class and author, already held, parents held, then the standing on
 * every backlink to an event it already held),
 * then the application's `checks`; it stores the admitted events, holds the
 * quarantined ones in its quarantine (`Quarantine`) and refuses the rest.
 * In full, the hub's checks run in `threat-model.md` §3's order: canonical
 * form, content address, authoring class and author, already held, parents
 * held, path agreements (`agree`), the standing on every backlink, then the
 * write relation a `"device"` tag declares (`authoring: { device: { relation,
 * at } }`) at its anchor; standing before the write relation, so an anchor
 * outside the standing is answered as a missing one (row 19). Before any
 * event is judged, the submission is held to its {@link Budgets}.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect } from "effect"

import { authoringOf, writeRelationOf } from "causalog/internal"

import { ADMISSION_BUDGETS } from "../protocol/SyncProtocol.js"

import type { EventId, Actor as LibraryActor, StorageFailure, Registry } from "causalog"
import type { ChainError } from "causalog/sync-ports"
import type { AdmissionBudget } from "../protocol/SyncProtocol.js"
import type { DateTime } from "effect"
import type { Position } from "causalog/store"

/**
 * What a hub function sees of a stored event: its id, tag and causal past.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ReadableNode {
	readonly id: string
	readonly tag: string
	readonly ancestors: ReadonlyArray<string>
}

/**
 * An actor's read standing at one position: the events it could read there.
 * `includes` answers for one held event.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Standing {
	readonly includes: (node: ReadableNode) => Effect.Effect<boolean, StorageFailure>
}

/**
 * A {@link Standing} from a predicate over the event.
 *
 * **Example** (A standing that reads the catalogue only)
 *
 * ```ts
 * import { Admission } from "@causalog/sync/hub"
 *
 * // Every book, and nothing of the loans or the members.
 * export const catalogueOnly = Admission.standing((node) => node.tag === "BookAdded")
 * // Standing
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const standing = (includes: (node: ReadableNode) => boolean): Standing => ({
	includes: (node) => Effect.succeed(includes(node)),
})

/**
 * The standing that includes every event.
 *
 * @since 0.1.0
 * @experimental
 */
export const everything: Standing = standing(() => true)

/**
 * A write relation: whether it holds for `actor` at the event `anchor` (its
 * id), as of the position `asOf`. `Anchor` is the anchor's id type: in
 * {@link make}'s `relations`, the id of the tag the declaring tag's `at`
 * backlink names.
 *
 * @since 0.1.0
 * @experimental
 */
export type Relation<Actor, Anchor extends string = string> = (
	actor: Actor,
	anchor: Anchor,
	asOf: Position
) => Effect.Effect<boolean, StorageFailure>

/**
 * What the actor could read as of the position `asOf`.
 *
 * @since 0.1.0
 * @experimental
 */
export type StandingOf<Actor> = (actor: Actor, asOf: Position) => Effect.Effect<Standing, StorageFailure>

// ============================================================================
// Verdicts (SEC02)
// ============================================================================

/**
 * What admission decided for one pushed event: stored (`Admitted`), held
 * apart until a hub command accepts or rejects it (`Quarantined`), or not
 * stored (`Refused`), each with why. A refusal by one of the hub's own
 * checks carries the chain error it answers with.
 *
 * @since 0.1.0
 * @experimental
 */
export type Verdict =
	| { readonly _tag: "Admitted" }
	| {
			readonly _tag: "Quarantined"
			readonly reason: string
			/**
			 * The refusal the device is answered with instead (threat model §4
			 * row 19): a backlink outside the author's standing is answered as
			 * one to a missing event, so admission is no existence oracle.
			 */
			readonly answer?: Refusal | undefined
	  }
	| Refusal

/**
 * A refused event's verdict.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Refusal {
	readonly _tag: "Refused"
	readonly reason: string
	readonly error?: ChainError | undefined
	/** The refused parent in another chain of the submission this event follows. */
	readonly follows?: string | undefined
}

/**
 * The verdict as the device is answered: a quarantined event with an
 * {@link Verdict} `answer` is answered as that refusal.
 *
 * **Example** (What the device hears of a held event)
 *
 * ```ts
 * import { Admission } from "@causalog/sync/hub"
 *
 * const held: Admission.Verdict = {
 *   _tag: "Quarantined",
 *   reason: "its book is outside the member's standing",
 *   answer: { _tag: "Refused", reason: "its book is not held" },
 * }
 * export const told = Admission.answered(held)
 * // { _tag: "Refused", reason: "its book is not held" }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const answered = (verdict: Verdict): Verdict =>
	verdict._tag === "Quarantined" && verdict.answer !== undefined ? verdict.answer : verdict

/**
 * The verdict that stores the event.
 *
 * @since 0.1.0
 * @experimental
 */
export const admitted: Verdict = { _tag: "Admitted" }

/**
 * The verdict that holds the event in the hub's quarantine, for `reason`.
 *
 * **Example** (A check that holds every return for review)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Admission } from "@causalog/sync/hub"
 *
 * export const reviewReturns: Admission.Check<unknown> = (event) =>
 *   Effect.succeed(event.tag === "BookReturned" ? Admission.quarantined("returns are reviewed") : undefined)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const quarantined = (reason: string): Verdict => ({ _tag: "Quarantined", reason })

/**
 * The verdict that refuses the event, for `reason`.
 *
 * **Example** (A check that refuses registrations from devices)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Admission } from "@causalog/sync/hub"
 *
 * export const atTheDesk: Admission.Check<unknown> = (event) =>
 *   Effect.succeed(event.tag === "MemberRegistered" ? Admission.refused("members register at the desk") : undefined)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const refused = (reason: string, error?: ChainError): Verdict => ({ _tag: "Refused", reason, error })

/**
 * A pushed event as admission's checks see it: its content, and where it sits in its chain.
 *
 * @since 0.1.0
 * @experimental
 */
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
 *
 * @since 0.1.0
 * @experimental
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
 *
 * @since 0.1.0
 * @experimental
 */
export type Check<Actor> = (
	event: SubmittedEvent,
	context: CheckContext<Actor>
) => Effect.Effect<Verdict | undefined, StorageFailure>

/**
 * The verdicts of a chain's events, in order, by `checks` (see the module's
 * comment). An event's descendants in the submission follow it: an event
 * with a parent earlier in `events` that was refused is refused with it (the
 * same verdict), and with a refused parent in another chain of the
 * submission (`earlier`, the verdicts of the chains judged before) is
 * refused naming it; one with a quarantined parent is quarantined, naming
 * the parent. Checks do not run on a follower.
 *
 * `ClockAhead` (`docs/architecture/threat-model.md` §5) is the
 * exception: an event with a parent held for it is not a follower. Its checks
 * run, and if they admit it, it is held for `ClockAhead` too, so the hub's
 * clock releases it with its parent; `hold` (the hub's clock check) runs on
 * every event the checks admit, and may hold it (a verdict) or not
 * (`undefined`). So no event skips a check by following a parent that the
 * clock alone holds.
 *
 * **Example** (The verdicts of a pushed chain's events)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Admission } from "@causalog/sync/hub"
 *
 * declare const events: ReadonlyArray<Admission.SubmittedEvent>
 * declare const context: Admission.CheckContext<unknown>
 *
 * const atTheDesk: Admission.Check<unknown> = (event) =>
 *   Effect.succeed(event.tag === "MemberRegistered" ? Admission.refused("members register at the desk") : undefined)
 *
 * export const verdicts = Admission.judge([atTheDesk], events, context)
 * // Effect<ReadonlyArray<Verdict>, StorageFailure>: one per event, in order
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const judge = <Actor>(
	checks: ReadonlyArray<Check<Actor>>,
	events: ReadonlyArray<SubmittedEvent>,
	context: CheckContext<Actor>,
	earlier: ReadonlyMap<string, Verdict> = new Map(),
	hold?: Check<Actor>
): Effect.Effect<ReadonlyArray<Verdict>, StorageFailure> =>
	Effect.gen(function* () {
		const byId = new Map<string, Verdict>()
		const verdicts: Array<Verdict> = []
		for (const event of events) {
			const parents = Object.values(event.backlinks).flatMap((id) => {
				const inChain = byId.get(id)
				const verdict = inChain ?? earlier.get(id)
				return verdict === undefined || verdict._tag === "Admitted" ? [] : [{ id, verdict, inChain: inChain !== undefined }]
			})
			// A follower is answered as its parent is: refused as it is, and
			// quarantined, answered with the parent's answer when it has one.
			const follow = (parent: { id: string; verdict: Refusal; inChain: boolean }): Refusal =>
				parent.inChain ? parent.verdict : { _tag: "Refused", reason: parent.verdict.reason, follows: parent.id }
			const refusedParent = parents.find((p) => p.verdict._tag === "Refused")
			// A parent held for `ClockAhead` is not followed: the event is judged
			// on its own, and held with it if its checks admit it (below).
			const quarantinedParent = parents.find((p) => p.verdict._tag === "Quarantined" && !isClockAhead(p.verdict))
			const clockAheadParent = parents.some((p) => isClockAhead(p.verdict))
			const parentAnswer =
				quarantinedParent?.verdict._tag === "Quarantined" ? quarantinedParent.verdict.answer : undefined
			let verdict: Verdict | undefined =
				refusedParent !== undefined
					? follow({ ...refusedParent, verdict: refusedParent.verdict as Refusal })
					: quarantinedParent !== undefined
						? {
								_tag: "Quarantined",
								reason: parentQuarantined(quarantinedParent.id),
								...(parentAnswer === undefined
									? {}
									: { answer: follow({ ...quarantinedParent, verdict: parentAnswer }) }),
							}
						: undefined
			for (const check of checks) {
				if (verdict !== undefined) break
				verdict = yield* check(event, context)
			}
			// An admitted event is held for `ClockAhead` with a parent held for it,
			// or when `hold` holds it (the hub's clock check).
			if ((verdict === undefined || verdict._tag === "Admitted") && clockAheadParent) verdict = quarantined(CLOCK_AHEAD)
			else if ((verdict === undefined || verdict._tag === "Admitted") && hold !== undefined) {
				verdict = (yield* hold(event, context)) ?? verdict
			}
			const settled = verdict ?? admitted
			byId.set(event.id, settled)
			verdicts.push(settled)
		}
		return verdicts
	})

/**
 * The reason the hub quarantines an event whose claimed time (`occurredAt`)
 * is ahead of its own clock by more than its `clockAhead` window
 * (`docs/architecture/threat-model.md` §5), and an event its checks admitted
 * that backlinks one. Such an event is released (accepted) once the hub's
 * clock passes its claimed time (`Quarantine.releaseDue`).
 *
 * @since 0.1.0
 * @experimental
 */
export const CLOCK_AHEAD = "ClockAhead"

/**
 * Whether `verdict` holds its event for {@link CLOCK_AHEAD}.
 *
 * **Example** (Whether the hub's clock releases a held event)
 *
 * ```ts
 * import { Admission } from "@causalog/sync/hub"
 *
 * declare const verdict: Admission.Verdict
 *
 * export const releasedByClock = Admission.isClockAhead(verdict)
 * // true for Admission.quarantined(Admission.CLOCK_AHEAD)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const isClockAhead = (verdict: Verdict): boolean =>
	verdict._tag === "Quarantined" && verdict.reason === CLOCK_AHEAD

/**
 * The reason an event is quarantined with when it backlinks a quarantined event.
 *
 * **Example** (Whether an event is held only for its parent)
 *
 * ```ts
 * import { Admission } from "@causalog/sync/hub"
 *
 * declare const verdict: Admission.Verdict
 * declare const loanId: string
 *
 * export const heldWithItsLoan =
 *   verdict._tag === "Quarantined" && verdict.reason === Admission.parentQuarantined(loanId)
 * // "parent <loanId> is quarantined" is the reason a return of a held loan gets
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const parentQuarantined = (parentId: string): string => `parent ${parentId} is quarantined`

// ============================================================================
// Budgets (SEC02, DR-22)
// ============================================================================

/**
 * Admission's budgets on one submission (`threat-model.md` §3, DR-22); over
 * any, the submission is refused whole, retryable in smaller ones
 * (`BatchTooLarge` naming the budget). The byte budget is the hub's
 * `SyncMaxBatchBytes` (8 MiB by default), checked before these.
 *
 * - `chainEvents`: the most events in one chain (2,000);
 * - `chainDepth`: the most in-chain ancestors on any path to an event of the
 *   chain (64);
 * - `parkedEvents`: the most events of the submission waiting on a missing
 *   parent (10,000): with a backlink to an event the hub holds nowhere
 *   (neither stored nor quarantined) and that is not in the submission.
 *   Events whose parents are held, quarantined or sent alongside are not
 *   parked, so a day of a device's offline readings never counts against it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Budgets {
	readonly chainEvents: number
	readonly chainDepth: number
	readonly parkedEvents: number
}

/**
 * DR-22's defaults: 2,000 events a chain, 64 deep inside a chain, 10,000 parked events.
 *
 * @since 0.1.0
 * @experimental
 */
export const defaultBudgets: Budgets = {
	chainEvents: ADMISSION_BUDGETS.chainEvents,
	chainDepth: ADMISSION_BUDGETS.chainDepth,
	parkedEvents: ADMISSION_BUDGETS.parkedEvents,
}

/**
 * What a submission is over: the budget, its limit, the count, and the chain that counts (none for `parkedEvents`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface OverBudget {
	readonly budget: AdmissionBudget
	readonly limit: number
	readonly count: number
	readonly chainId?: string | undefined
}

/**
 * The first chain-shaped budget a chain is over (`chainEvents`, then
 * `chainDepth`), if any. An event's depth is the length of the longest path
 * of in-chain backlinks from it (0 for an event with no parent in the chain).
 *
 * **Example** (Whether a chain is too deep for a tighter budget)
 *
 * ```ts
 * import { Admission } from "@causalog/sync/hub"
 * import type { EventChain } from "@causalog/sync"
 *
 * declare const chain: EventChain
 *
 * export const over = Admission.chainOverBudget(chain, { ...Admission.defaultBudgets, chainDepth: 16 })
 * // OverBudget | undefined, e.g. { budget: "chainDepth", limit: 16, count: 20, chainId }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const chainOverBudget = (
	chain: {
		readonly chainId: string
		readonly events: ReadonlyArray<{ readonly id: string; readonly backlinks: { readonly [key: string]: string } }>
	},
	budgets: Budgets
): OverBudget | undefined => {
	if (chain.events.length > budgets.chainEvents) {
		return { budget: "chainEvents", limit: budgets.chainEvents, count: chain.events.length, chainId: chain.chainId }
	}
	const depth = new Map<string, number>()
	let deepest = 0
	for (const event of chain.events) {
		let own = 0
		for (const parent of Object.values(event.backlinks)) {
			const parentDepth = depth.get(parent)
			if (parentDepth !== undefined && parentDepth + 1 > own) own = parentDepth + 1
		}
		depth.set(event.id, own)
		if (own > deepest) deepest = own
	}
	return deepest > budgets.chainDepth
		? { budget: "chainDepth", limit: budgets.chainDepth, count: deepest, chainId: chain.chainId }
		: undefined
}

/**
 * The application's functions admission judges by, with the registry they are for.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Admission<Actor> {
	readonly registry: Registry.Any
	/**
	 * The descriptions of the published registry builds (`Registry.describe`
	 * of each build devices may run, as the deploys recorded them): a device's
	 * deprecated tags are judged by the build its recorded fingerprint names
	 * (`docs/architecture/evolution.md` §2, rule 4). The hub's own registry is
	 * always known; a fingerprint of no known build is judged to know every
	 * deprecation.
	 */
	readonly published: ReadonlyArray<Registry.RegistryDescription>
	/** The write relations by name, each judging an anchor's id. */
	readonly relations: { readonly [name: string]: Relation<Actor> }
	readonly standing: StandingOf<Actor>
	/** The application's own checks, run after the hub's (see the module's comment). */
	readonly checks: ReadonlyArray<Check<Actor>>
	/** The submission's budgets ({@link defaultBudgets} where not given). */
	readonly budgets: Budgets
}

/** The tag a backlink names: one tag, a union's tags, or an optional backlink's. */
type TargetOf<Backlink> = Backlink extends { readonly target: infer Target }
	? Target extends ReadonlyArray<infer Tag> ? Tag : Target
	: Backlink extends ReadonlyArray<infer Tag>
		? Tag
		: Backlink

/** An event id of each tag of `Tag`. */
type IdOf<Tag> = Tag extends string ? EventId<Tag> : never

/** The write relations the `"device"` tags of `Events` declare: each name, with the tag its anchor is. */
type DeclaredRelations<Events> = {
	[Tag in keyof Events]: NonNullable<Events[Tag] extends { readonly writeRelation?: infer W } ? W : never> extends infer W
		? W extends { readonly relation: infer Name extends string; readonly at: infer At extends string }
			? {
					readonly name: Name
					readonly anchor: TargetOf<Events[Tag] extends { readonly backlinks: infer B } ? B[At & keyof B] : never>
				}
			: never
		: never
}[keyof Events]

/**
 * The `relations` {@link make} takes for a registry whose events are `Events`:
 * each write relation its `"device"` tags declare, by name, judging the id of
 * the tag its `at` backlink names. A registry typed without its literal (a
 * `Registry.Any`) takes any names.
 *
 * @since 0.1.0
 * @experimental
 */
export type RelationsOf<Events, Actor> = string extends keyof Events
	? { readonly [name: string]: Relation<Actor> }
	: { readonly [D in DeclaredRelations<Events> as D["name"]]: Relation<Actor, IdOf<D["anchor"]>> }

/** {@link make}'s `relations` option: required when the registry declares a write relation, and none otherwise. */
type RelationsOption<Events, Actor> = string extends keyof Events
	? { readonly relations?: RelationsOf<Events, Actor> }
	: [DeclaredRelations<Events>] extends [never]
		? { readonly relations?: { readonly [name: string]: never } }
		: { readonly relations: RelationsOf<Events, Actor> }

/**
 * The options of {@link make} for a registry whose events are `Events`.
 *
 * @since 0.1.0
 * @experimental
 */
export type MakeOptions<Actor, Events> = RelationsOption<Events, Actor> & {
	readonly standing: StandingOf<Actor>
	readonly checks?: ReadonlyArray<Check<Actor>>
	readonly published?: ReadonlyArray<Registry.RegistryDescription>
	readonly budgets?: Partial<Budgets>
}

/**
 * Admission over the application's functions: the write relations by name,
 * the actor's standing and any checks of its own, each of the caller's
 * `Actor` (by default the library's `Actor.Value`, as the authentication
 * middleware provides it), and the submission's budgets (DR-22's defaults
 * where not given).
 *
 * `relations` names exactly the write relations the registry's `"device"`
 * tags declare (`authoring: { device: { relation, at } }`), typed from the
 * registry's literal ({@link RelationsOf}). At run time too, a missing one or
 * one the registry does not declare throws here, naming it, at the hub's
 * composition, not at the first event.
 *
 * The registry's type parameter comes first, so the typing cannot be lost to
 * a default: an application's actor is inferred from `standing`'s annotation
 * (`standing: (actor: Actor.Value<App>, asOf) => …`), or given after the
 * registry's type (`make<typeof registry, Actor.Value<App>>(registry, …)`);
 * `make<Actor.Value<App>>(…)` does not compile.
 *
 * **Example** (Admission for the library's devices)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Admission } from "@causalog/sync/hub"
 * import { library } from "./library.js"
 *
 * export const admit = Admission.make(library, {
 *   // What the actor could read as of the position it last acknowledged: here, everything.
 *   standing: () => Effect.succeed(Admission.everything),
 *   checks: [
 *     (event) => Effect.succeed(event.tag === "BookReturned" ? Admission.quarantined("returns are reviewed") : undefined),
 *   ],
 *   budgets: { chainEvents: 500 },
 * })
 * // Admission<Actor.Value>: the hub's `admit`
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = <R extends Registry.Any, Actor = LibraryActor.Value>(
	registry: R,
	options: MakeOptions<Actor, R["events"]>
): Admission<Actor> => {
	const relations = (options.relations ?? {}) as { readonly [name: string]: Relation<Actor> }
	const declared = new Set<string>()
	const missing = Object.keys(registry.events)
		.sort()
		.flatMap((tag) => {
			const relation = authoringOf(registry, tag) === "device" ? writeRelationOf(registry, tag) : undefined
			if (relation === undefined) return []
			declared.add(relation.relation)
			return Object.hasOwn(relations, relation.relation) ? [] : [`${tag} (relation "${relation.relation}")`]
		})
	if (missing.length > 0) {
		throw new Error(
			`Admission.make: the registry's device tags declare write relations not among \`relations\`: ${missing.join(", ")}`
		)
	}
	const extra = Object.keys(relations)
		.filter((name) => !declared.has(name))
		.sort()
	if (extra.length > 0) {
		throw new Error(
			`Admission.make: \`relations\` names write relations no device tag of the registry declares: ${extra.map((name) => `"${name}"`).join(", ")}`
		)
	}
	return {
		registry,
		published: options.published ?? [],
		relations,
		standing: options.standing,
		checks: options.checks ?? [],
		budgets: { ...defaultBudgets, ...options.budgets },
	}
}
