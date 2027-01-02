/**
 * In-memory replicas: `k` memory stores of one model,
 * commands placed on replicas, sync steps, a partition, and convergence after
 * quiescence (R6).
 *
 * - **Replicas.** {@link make} builds `k` memory stores of the command
 *   registry's event registry. `setup` runs on each at logical time 0, so the
 *   replicas start equal (the same events, the same ids).
 * - **Commands.** {@link Cluster.run} runs a command on one replica, decided
 *   against that replica's store as it is (no lag: a replica's own writes are
 *   sequential; concurrency is between replicas). Time belongs to the cluster:
 *   each run takes the next logical tick, so two replicas running the same
 *   command with the same input append different events, as two devices would.
 * - **Sync steps.** {@link Cluster.sync} moves a downward-closed set of the
 *   events one replica holds and another lacks through the receiver's
 *   `insertReplicatedEvent`, carried there by the cluster's {@link Transport}:
 *   {@link merge} (the default) hands the events over in process;
 *   `SyncReplicas.transport()` of `@causalog/testing/sync` runs each
 *   replica as a device of one hub and carries them through it, pushed by the
 *   device's worker and admitted by the hub's admission, then fetched from the
 *   hub. An event the transport does not deliver is **withheld**, with the
 *   reason. The set is delivered in a chosen order. An event whose parent has not arrived
 *   is refused with `CausalParentMissing` (contract rule 1) and **parked**
 *   outside the store; each later insert retries the parked events, so a child
 *   delivered before its parent applies once the parent does. The store's
 *   append rule is never weakened.
 * - **Partition.** {@link Cluster.partition} splits the replicas into groups;
 *   a sync across groups delivers nothing until {@link Cluster.heal}. A run of
 *   {@link converge} uses one partition by default, healed before quiescence.
 * - **Quiescence and convergence.** {@link Cluster.quiesce} syncs every
 *   reachable pair until a whole round moves nothing; {@link Cluster.compare}
 *   then says whether every replica holds the same events (id, tag, encoded
 *   payload, encoded backlinks, `occurredAt`, ancestor closure) with nothing
 *   parked.
 * - **Sampled schedules.** {@link converge} draws schedules from a seed:
 *   commands on random replicas and sync steps between random replicas of one
 *   side (random down-sets, random delivery orders: parents first, children
 *   first or shuffled), then heals, quiesces and compares; it fails with
 *   {@link Diverged} on the first schedule whose replicas differ. Every
 *   schedule is reproducible from its seed. An `afterQuiescence` hook runs on the healed,
 *   quiesced cluster (the rules re-checked under merge).
 *
 * - **Transports agree.** {@link agree} runs {@link converge} and
 *   {@link classify} under two transports and fails with {@link Diverged},
 *   carrying both answers, when they differ.
 *
 * Out of scope here: clock skew, more than one partition by default.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { EventStore, Model } from "causalog"
import type { Actor } from "causalog"

import { asSetupActor } from "../internal/setupActor.js"
import { Sequenced } from "causalog/store"
import { sequenceOf } from "causalog/internal"
import { Memory } from "causalog/memory"
import { SyncInbox } from "../internal/coreSource.js"
import type { Registry } from "causalog"
import type { AnyRule, FetchEventResponse, Kind, UnderMerge } from "../internal/coreSource.js"
import { Clock, Data, DateTime, Effect, Layer, Stream } from "effect"

import * as Explore from "./Explore.js"
import * as Rules from "./Rules.js"

import type { Scope } from "effect"


// ============================================================================
// Options and steps
// ============================================================================

/**
 * One replica's store, as a {@link Transport} builds it.
 *
 * @since 0.1.0
 * @experimental
 */
export type ReplicaStore = Layer.Layer<EventStore | Sequenced | SyncInbox>

/**
 * An event a transport did not deliver, and why.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Withheld {
	readonly id: string
	readonly reason: string
}

/**
 * What a transport carried from one replica toward another.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Carried {
	/** The events that reached the receiver's side, as it receives them, in the order given. */
	readonly arrived: ReadonlyArray<FetchEventResponse>
	readonly withheld: ReadonlyArray<Withheld>
}

/**
 * The replicas' stores and the way between them, for one cluster.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Network {
	/** One store per replica, empty. */
	readonly stores: ReadonlyArray<ReplicaStore>
	/**
	 * Carries `events` (held by `from`, as it ships them, in delivery order)
	 * toward `to`. Never inserts them: the cluster does, through `to`'s
	 * `insertReplicatedEvent`, parking what arrives before its parent.
	 */
	readonly carry: (from: number, to: number, events: ReadonlyArray<FetchEventResponse>) => Effect.Effect<Carried>
}

/**
 * How replicas reach each other: `connect` builds `replicas` stores of
 * `registry` and the way between them, living as long as the scope.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Transport {
	/** Names the transport in reports (`"merge"`, `"sync"`). */
	readonly name: string
	readonly connect: (registry: Registry.Any, replicas: number) => Effect.Effect<Network, never, Scope.Scope>
}

/**
 * In-memory merging: `k` memory stores, the events handed over in process, none withheld.
 *
 * @since 0.1.0
 * @experimental
 */
export const merge: Transport = {
	name: "merge",
	connect: (registry, replicas) =>
		Effect.map(
			Effect.forEach(Array.from({ length: replicas }), () =>
				Effect.map(Layer.build(Memory.layer(registry)), (context): ReplicaStore => Layer.succeedContext(context))
			),
			(stores) => ({ stores, carry: (_from, _to, events) => Effect.succeed({ arrived: events, withheld: [] }) })
		),
}

/** The transport an option names: {@link merge} by default. */
const transportOf = (transport: ReplicasOptions["transport"]): Transport =>
	transport === undefined || transport === "merge" ? merge : transport

/**
 * @since 0.1.0
 * @experimental
 */
export interface ReplicasOptions {
	/** How many replicas, `k` (default 3). */
	readonly replicas?: number
	/** Runs on every replica at logical time 0 (seed events, say), as the caller's actor, else the system actor `"causalog/testing"`: the replicas start equal. */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore | Actor.Actor>
	/** The commands placed on replicas, by name (default: every command of the registry). */
	readonly commands?: ReadonlyArray<string>
	/** Per command name: how its inputs are formed (as {@link Explore.ExploreOptions.inputs}). */
	readonly inputs?: Readonly<Record<string, Explore.CommandInputs>>
	/**
	 * How the replicas reach each other: `"merge"` ({@link merge}, the
	 * default), or a {@link Transport} such as `SyncReplicas.transport()` of
	 * `@causalog/testing/sync`, which runs each replica as a device of one hub
	 * (that entry is the only one importing `@causalog/sync`, an optional peer).
	 */
	readonly transport?: "merge" | Transport
}

/**
 * The order a sync step delivers its events in: `"parents-first"` (sequence
 * order on the sender), `"children-first"` (the reverse: every event but the
 * roots parks, then applies) or `"shuffled"` (a seeded random order).
 *
 * @since 0.1.0
 * @experimental
 */
export type Delivery = "parents-first" | "children-first" | "shuffled"

/**
 * @since 0.1.0
 * @experimental
 */
export interface SyncOptions {
	/**
	 * The events to move (default: every event `from` holds that `to` lacks).
	 * With `close` (the default) they are closed downward: their ancestors that
	 * `from` holds and `to` lacks move too.
	 */
	readonly ids?: ReadonlyArray<string>
	/** Close `ids` downward (default true). False moves exactly `ids`, so a child can arrive without its parent. */
	readonly close?: boolean
	/** Default `"parents-first"`. */
	readonly delivery?: Delivery
	/** Seeds a `"shuffled"` delivery (default 0). */
	readonly seed?: number
}

/**
 * One thing that happened to the cluster, in order.
 *
 * @since 0.1.0
 * @experimental
 */
export type Step =
	| {
			readonly _tag: "Run"
			readonly replica: number
			readonly command: string
			/** The encoded input the command ran with. */
			readonly input: unknown
			/** Its logical time, in seconds after {@link Explore.EPOCH}. */
			readonly time: number
			readonly outcome: Explore.Outcome
	  }
	| {
			readonly _tag: "Sync"
			readonly from: number
			readonly to: number
			/** The ids delivered, in delivery order (none when `blocked`). */
			readonly delivered: ReadonlyArray<string>
			/** The ids refused with `CausalParentMissing` on delivery and parked. */
			readonly parked: ReadonlyArray<string>
			/** The ids the receiver's store took, in the order it took them (parked ones once their parents arrived). */
			readonly applied: ReadonlyArray<string>
			/** The two replicas are on different sides of a partition: nothing moved. */
			readonly blocked: boolean
			/** The ids the transport did not deliver, with why (absent when it delivered every one). */
			readonly withheld?: ReadonlyArray<Withheld>
	  }
	| { readonly _tag: "Partition"; readonly groups: ReadonlyArray<ReadonlyArray<number>> }
	| { readonly _tag: "Heal" }

/**
 * One stored event as replicas are compared.
 *
 * @since 0.1.0
 * @experimental
 */
export interface StoredEvent {
	readonly id: string
	readonly tag: string
	/** The encoded payload as canonical JSON (keys sorted). */
	readonly payload: string
	readonly backlinks: Readonly<Record<string, string>>
	readonly occurredAt: number
	/** The ancestor closure, sorted. */
	readonly closure: ReadonlyArray<string>
}

/**
 * Whether every replica holds the same events with nothing parked, and where not.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Comparison {
	readonly equal: boolean
	/** Per replica: how many events it holds. */
	readonly sizes: ReadonlyArray<number>
	/**
	 * One line per difference against replica 0, and per replica with parked
	 * events; a missing event the transport withheld says why.
	 */
	readonly differences: ReadonlyArray<string>
}

/**
 * What {@link Cluster.quiesce} did.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Quiescence {
	/** Rounds of syncing every reachable ordered pair, the last of which moved nothing. */
	readonly rounds: number
	/** Events applied in all. */
	readonly applied: number
}

/**
 * `k` replicas of one model (see the module comment).
 *
 * @since 0.1.0
 * @experimental
 */
export interface Cluster {
	readonly size: number
	/** Runs `command` with `input` (encoded) on `replica`, at the next logical tick. */
	readonly run: (replica: number, command: string, input: unknown) => Effect.Effect<Extract<Step, { _tag: "Run" }>>
	/** Moves events from `from` to `to` through `to`'s `insertReplicatedEvent` (see {@link SyncOptions}). */
	readonly sync: (from: number, to: number, options?: SyncOptions) => Effect.Effect<Extract<Step, { _tag: "Sync" }>>
	/** Splits the replicas into `groups` (every replica in exactly one); a sync across groups moves nothing. */
	readonly partition: (groups: ReadonlyArray<ReadonlyArray<number>>) => Effect.Effect<void>
	/** Ends the partition. */
	readonly heal: Effect.Effect<void>
	/** Whether `from` can sync to `to` now. */
	readonly reachable: (from: number, to: number) => boolean
	/** Syncs every reachable ordered pair, parents first, until a round moves nothing. */
	readonly quiesce: Effect.Effect<Quiescence>
	/** Compares the replicas (see {@link Comparison}). */
	readonly compare: Effect.Effect<Comparison>
	/** A replica's events, sorted by id. */
	readonly events: (replica: number) => Effect.Effect<ReadonlyArray<StoredEvent>>
	/** The ids parked at a replica, waiting for a parent. */
	readonly parked: (replica: number) => ReadonlyArray<string>
	/** Runs `effect` on a replica's store (to read it, or check a rule there). */
	readonly on: <A, E>(replica: number, effect: Effect.Effect<A, E, EventStore>) => Effect.Effect<A, E>
	/** Every step so far, in order. */
	readonly steps: ReadonlyArray<Step>
}

// ============================================================================
// Reading a replica
// ============================================================================

/** Canonical JSON: object keys sorted at every depth. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

/** One held event: as compared, and as a sender ships it. */
interface Held {
	readonly sequence: number
	readonly stored: StoredEvent
	readonly wire: FetchEventResponse
}

/** Every event of the store in context, in sequence order. */
const heldEvents = (registry: Registry.Any) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const stream = store.queryEncoded(Model.kit(registry).Filter.tag(...Object.keys(registry.events)))
		const nodes = Array.from(yield* Stream.runCollect(stream))
		return nodes
			.map(
				(node): Held => ({
					sequence: sequenceOf(node),
					stored: {
						id: node.id,
						tag: node.tag,
						payload: canonical(node.encodedPayload),
						backlinks: node.parents,
						occurredAt: DateTime.toEpochMillis(node.occurredAt),
						closure: [...node.ancestors].sort(),
					},
					wire: {
						id: node.id,
						tag: node.tag,
						payload: node.encodedPayload,
						occurredAt: node.occurredAt,
						persistedAt: node.stored.persistedAt,
						backlinks: node.parents,
						...(node.rev === undefined ? {} : { rev: node.rev }),
					} as FetchEventResponse,
				})
			)
			.sort((a, b) => a.sequence - b.sequence)
	}).pipe(Effect.orDie)

const sameEvent = (a: StoredEvent, b: StoredEvent): boolean =>
	a.tag === b.tag &&
	a.payload === b.payload &&
	canonical(a.backlinks) === canonical(b.backlinks) &&
	a.occurredAt === b.occurredAt &&
	a.closure.join(",") === b.closure.join(",")

// ============================================================================
// Seeded draws
// ============================================================================

/** A small seeded generator (mulberry32): `next(bound)` is an integer below `bound`. */
const generator = (seed: number) => {
	let state = seed >>> 0
	return (bound: number): number => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * bound)
	}
}

const shuffle = <A>(items: ReadonlyArray<A>, next: (bound: number) => number): ReadonlyArray<A> => {
	const out = [...items]
	for (let i = out.length - 1; i > 0; i--) {
		const j = next(i + 1)
		;[out[i], out[j]] = [out[j]!, out[i]!]
	}
	return out
}

// ============================================================================
// The cluster
// ============================================================================

/** `insertReplicatedEvent`'s verdict on one delivery: taken, or refused for a missing parent. */
const insert = (wire: FetchEventResponse) =>
	Effect.gen(function* () {
		const inbox = yield* SyncInbox
		return yield* inbox.insertReplicatedEvent(wire).pipe(
			Effect.as(true),
			Effect.catchTag("CausalParentMissing", () => Effect.succeed(false)),
			Effect.orDie
		)
	})

/**
 * Builds `k` replicas of `registry`'s event registry, each with `setup` run at
 * logical time 0 (see the module comment). The stores live as long as the scope.
 *
 * **Example** (A book added at one desk reaches the other)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Replicas } from "@causalog/testing/internal"
 * import { Library, setup } from "./library.js"
 *
 * const seeded = setup.pipe(Actor.provide(Actor.system("library/test")))
 *
 * const program = Effect.gen(function* () {
 *   const desks = yield* Replicas.make(Library, { replicas: 2, setup: seeded })
 *   // `run` names the command as the model does: `BookAdded`, not its event's id.
 *   yield* desks.run(0, "BookAdded", { title: "Emma", isbn: "978-0141439587" })
 *   yield* desks.sync(0, 1)
 *   const { equal, sizes } = yield* desks.compare
 *   console.log(equal, sizes) // true [3, 3]
 * }).pipe(Effect.scoped)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = (
	model: Explore.ModelCommands,
	options: ReplicasOptions = {}
): Effect.Effect<Cluster, never, Scope.Scope> =>
	Effect.gen(function* () {
		const k = options.replicas ?? 3
		if (!Number.isInteger(k) || k < 1) return yield* Effect.die(new RangeError(`Replicas: ${k} replicas`))
		const eventRegistry = model.events
		const network = yield* transportOf(options.transport).connect(eventRegistry, k)
		const stores = network.stores
		if (stores.length !== k) return yield* Effect.die(new RangeError(`Replicas: the transport built ${stores.length} stores of ${k}`))
		/** The latest reason the transport withheld each event, by id. */
		const withheldWhy = new Map<string, string>()
		const parkedAt: Array<Map<string, FetchEventResponse>> = stores.map(() => new Map())
		const steps: Array<Step> = []
		let side: ReadonlyArray<number> | undefined
		let tick = 0

		const check = (replica: number) => {
			if (!Number.isInteger(replica) || replica < 0 || replica >= k) {
				throw new RangeError(`Replicas: no replica ${replica} of ${k}`)
			}
		}
		const on = <A, E>(replica: number, effect: Effect.Effect<A, E, EventStore | Sequenced | SyncInbox>): Effect.Effect<A, E> =>
			Effect.suspend(() => {
				check(replica)
				return Effect.provide(effect, stores[replica]!)
			})

		if (options.setup !== undefined) {
			const setup = asSetupActor(options.setup)
			yield* Effect.forEach(stores, (_, r) =>
				on(r, Effect.orDie(setup).pipe(Effect.provideService(Clock.Clock, Explore.fixedClock(0)))),
			{ discard: true })
		}

		const run: Cluster["run"] = (replica, command, input) =>
			Effect.gen(function* () {
				const definition = model.commands[command]
				if (definition === undefined) return yield* Effect.die(new Error(`Replicas: no command "${command}" in the registry`))
				const time = ++tick
				const outcome = yield* on(
					replica,
					Effect.gen(function* () {
						const store = yield* EventStore
						const sequenced = yield* Sequenced
						const snapshot = yield* Effect.orDie(sequenced.head.current)
						const { outcome } = yield* Explore.runDecision(
							{ model: { command: definition }, input: input as Readonly<Record<string, unknown>>, snapshot },
							time
						)
						return outcome
					})
				)
				const step = { _tag: "Run", replica, command, input, time, outcome } as const
				steps.push(step)
				return step
			})

		const reachable = (from: number, to: number): boolean => side === undefined || side[from] === side[to]

		const sync: Cluster["sync"] = (from, to, syncOptions = {}) =>
			Effect.gen(function* () {
				check(from)
				check(to)
				if (!reachable(from, to)) {
					const step = { _tag: "Sync", from, to, delivered: [], parked: [], applied: [], blocked: true } as const
					steps.push(step)
					return step
				}
				const sent = yield* on(from, heldEvents(eventRegistry))
				const has = new Set((yield* on(to, heldEvents(eventRegistry))).map((held) => held.stored.id))
				const missing = sent.filter((held) => !has.has(held.stored.id))
				let chosen: ReadonlyArray<Held>
				if (syncOptions.ids === undefined) chosen = missing
				else if (syncOptions.close === false) {
					const wanted = new Set(syncOptions.ids)
					chosen = missing.filter((held) => wanted.has(held.stored.id))
				} else {
					const wanted = new Set(syncOptions.ids)
					for (const held of missing) if (wanted.has(held.stored.id)) for (const a of held.stored.closure) wanted.add(a)
					chosen = missing.filter((held) => wanted.has(held.stored.id))
				}
				const delivery = syncOptions.delivery ?? "parents-first"
				const ordered =
					delivery === "parents-first"
						? chosen
						: delivery === "children-first"
							? [...chosen].reverse()
							: shuffle(chosen, generator(syncOptions.seed ?? 0))

				const carried = yield* network.carry(from, to, ordered.map((held) => held.wire))
				for (const { id, reason } of carried.withheld) withheldWhy.set(id, reason)
				const park = parkedAt[to]!
				const parked: Array<string> = []
				const applied: Array<string> = []
				yield* on(
					to,
					Effect.gen(function* () {
						for (const wire of carried.arrived) {
							if (!(yield* insert(wire))) {
								park.set(wire.id, wire)
								parked.push(wire.id)
								continue
							}
							applied.push(wire.id)
							// A parent arrived: retry the parked events until none applies.
							let progress = true
							while (progress) {
								progress = false
								for (const [id, wire] of park) {
									if (yield* insert(wire)) {
										park.delete(id)
										applied.push(id)
										progress = true
									}
								}
							}
						}
					})
				)
				const step = {
					_tag: "Sync",
					from,
					to,
					delivered: ordered.map((held) => held.wire.id),
					parked,
					applied,
					blocked: false,
					...(carried.withheld.length === 0 ? {} : { withheld: carried.withheld }),
				} as const
				steps.push(step)
				return step
			})

		const partition: Cluster["partition"] = (groups) =>
			Effect.suspend(() => {
				const assigned: Array<number | undefined> = stores.map(() => undefined)
				groups.forEach((group, g) =>
					group.forEach((r) => {
						check(r)
						if (assigned[r] !== undefined) throw new RangeError(`Replicas: replica ${r} is in two groups`)
						assigned[r] = g
					})
				)
				const unassigned = assigned.findIndex((g) => g === undefined)
				if (unassigned >= 0) throw new RangeError(`Replicas: replica ${unassigned} is in no group`)
				side = assigned as ReadonlyArray<number>
				steps.push({ _tag: "Partition", groups })
				return Effect.void
			})

		const heal = Effect.sync(() => {
			side = undefined
			steps.push({ _tag: "Heal" })
		})

		const quiesce = Effect.gen(function* () {
			let rounds = 0
			let total = 0
			for (;;) {
				rounds++
				let moved = 0
				for (let from = 0; from < k; from++) {
					for (let to = 0; to < k; to++) {
						if (from === to || !reachable(from, to)) continue
						const step = yield* sync(from, to)
						moved += step.applied.length
					}
				}
				total += moved
				if (moved === 0) return { rounds, applied: total } satisfies Quiescence
			}
		})

		const events = (replica: number) =>
			Effect.map(on(replica, heldEvents(eventRegistry)), (held) =>
				held.map((h) => h.stored).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			)

		const why = (id: string): string => {
			const reason = withheldWhy.get(id)
			return reason === undefined ? "" : ` (withheld: ${reason})`
		}

		const compare = Effect.gen(function* () {
			const all = yield* Effect.forEach(stores, (_, r) => events(r))
			const differences: Array<string> = []
			const first = new Map(all[0]!.map((event) => [event.id, event]))
			all.forEach((held, r) => {
				if (parkedAt[r]!.size > 0) differences.push(`replica ${r} has ${parkedAt[r]!.size} parked: ${[...parkedAt[r]!.keys()].join(", ")}`)
				if (r === 0) return
				const mine = new Map(held.map((event) => [event.id, event]))
				for (const [id, event] of first) {
					const other = mine.get(id)
					if (other === undefined) differences.push(`replica ${r} lacks ${event.tag} ${id}${why(id)}`)
					else if (!sameEvent(event, other)) differences.push(`replica ${r} holds ${event.tag} ${id} differently`)
				}
				for (const [id, event] of mine) {
					if (!first.has(id)) differences.push(`replica ${r} holds ${event.tag} ${id}, which replica 0 lacks${why(id)}`)
				}
			})
			return { equal: differences.length === 0, sizes: all.map((held) => held.length), differences } satisfies Comparison
		})

		return {
			size: k,
			run,
			sync,
			partition,
			heal,
			reachable,
			quiesce,
			compare,
			events,
			parked: (replica) => {
				check(replica)
				return [...parkedAt[replica]!.keys()]
			},
			on,
			steps,
		} satisfies Cluster
	})

// ============================================================================
// Sampled schedules
// ============================================================================

/**
 * @since 0.1.0
 * @experimental
 */
export interface ConvergeOptions<A = unknown> extends ReplicasOptions {
	/** Seeds every schedule (schedule `i` draws from `seed + i`; default 0). */
	readonly seed?: number
	/** How many schedules (default 20). */
	readonly schedules?: number
	/** Commands and sync steps drawn per schedule, before the heal (default 10). */
	readonly steps?: number
	/**
	 * The partition the schedule runs under until it heals: the groups, or
	 * `false` for none. Default one partition: the first `ceil(k / 2)`
	 * replicas against the rest (none when `k` is 1).
	 */
	readonly partition?: ReadonlyArray<ReadonlyArray<number>> | false
	/** Out of 100, how many drawn steps are commands; the rest are sync steps (default 60). */
	readonly runShare?: number
	/** Runs on each schedule's cluster once it has healed, quiesced and compared equal. */
	readonly afterQuiescence?: (cluster: Cluster, schedule: number) => Effect.Effect<A>
}

/**
 * One sampled schedule and how it ended.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Schedule<A = unknown> {
	readonly seed: number
	readonly steps: ReadonlyArray<Step>
	readonly quiescence: Quiescence
	readonly comparison: Comparison
	/** What `afterQuiescence` returned, if given. */
	readonly result: A | undefined
}

/**
 * @since 0.1.0
 * @experimental
 */
export interface ConvergenceReport<A = unknown> {
	readonly schedules: ReadonlyArray<Schedule<A>>
	readonly text: string
}

/**
 * A schedule after which the replicas differ, healed and quiesced.
 *
 * @since 0.1.0
 * @experimental
 */
export class Diverged extends Data.TaggedError("Diverged")<{
	readonly seed: number
	readonly steps: ReadonlyArray<Step>
	readonly differences: ReadonlyArray<string>
	/**
	 * When two transports disagree ({@link agree}): each one's answer (its
	 * convergence and under-merge reports as text), by transport name.
	 */
	readonly answers?: Readonly<Record<string, string>>
}> {
	override get message(): string {
		if (this.answers !== undefined) {
			return [
				`the transports disagree (seed ${this.seed}):`,
				...this.differences.map((line) => `  ${line}`),
				...Object.entries(this.answers).flatMap(([name, answer]) => [
					`under ${name}:`,
					...answer.split("\n").map((line) => `  ${line}`),
				]),
			].join("\n")
		}
		return [
			`replicas differ after quiescence (schedule seed ${this.seed}):`,
			...this.differences.map((line) => `  ${line}`),
			"schedule:",
			...this.steps.map((step) => `  ${describeStep(step)}`),
		].join("\n")
	}
}

/**
 * One step as a line of text.
 *
 * **Example** (Printing what happened to a cluster)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Replicas } from "@causalog/testing/internal"
 * import { Library, setup } from "./library.js"
 *
 * const seeded = setup.pipe(Actor.provide(Actor.system("library/test")))
 *
 * const program = Effect.gen(function* () {
 *   const cluster = yield* Replicas.make(Library, { setup: seeded })
 *   yield* cluster.partition([[0, 1], [2]])
 *   yield* cluster.sync(0, 2)
 *   yield* cluster.heal
 *   for (const step of cluster.steps) console.log(Replicas.describeStep(step))
 * }).pipe(Effect.scoped)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const describeStep = (step: Step): string => {
	switch (step._tag) {
		case "Run":
			return `r${step.replica}: ${step.command} ${JSON.stringify(step.input)} at ${step.time} → ${step.outcome._tag}`
		case "Sync":
			return step.blocked
				? `r${step.from} → r${step.to}: blocked by the partition`
				: `r${step.from} → r${step.to}: ${step.delivered.length} delivered, ${step.parked.length} parked, ${step.applied.length} applied` +
						(step.withheld === undefined
							? ""
							: `, ${step.withheld.length} withheld (${[...new Set(step.withheld.map((w) => w.reason))].join("; ")})`)
		case "Partition":
			return `partition ${step.groups.map((group) => `{${group.map((r) => `r${r}`).join(", ")}}`).join(" | ")}`
		case "Heal":
			return "heal"
	}
}

const defaultPartition = (k: number): ReadonlyArray<ReadonlyArray<number>> | false => {
	if (k < 2) return false
	const cut = Math.ceil(k / 2)
	return [Array.from({ length: cut }, (_, i) => i), Array.from({ length: k - cut }, (_, i) => cut + i)]
}

/** A command on a replica drawn from what that replica holds, or none when no command's inputs can be formed. */
const drawRun = (
	cluster: Cluster,
	models: ReadonlyArray<Explore.CommandModel>,
	replica: number,
	next: (bound: number) => number
) =>
	Effect.gen(function* () {
		const held = yield* cluster.events(replica)
		const pools = (model: Explore.CommandModel) =>
			model.ids.map(([, tag]) => held.filter((event) => event.tag === tag).map((event) => event.id).sort())
		const feasible = models.filter((model) => model.bases.length > 0 && pools(model).every((pool) => pool.length > 0))
		if (feasible.length === 0) return undefined
		const model = feasible[next(feasible.length)]!
		const base = model.bases[next(model.bases.length)]!
		const picks = pools(model)
		const input = { ...base, ...Object.fromEntries(model.ids.map(([key], i) => [key, picks[i]![next(picks[i]!.length)]])) }
		return yield* cluster.run(replica, model.command.name, input)
	})

/**
 * Convergence over sampled schedules (R6): for each schedule, `k` replicas
 * start from `setup`, split by the partition, take `steps` drawn commands and
 * sync steps (each sync between two replicas of one side, a random down-set
 * of what the receiver lacks, in a random delivery order), heal, quiesce and
 * compare. Fails with {@link Diverged} on the first schedule whose replicas
 * differ.
 *
 * **Example** (Replicas agree after sampled schedules)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Replicas } from "@causalog/testing/internal"
 * import { Library, setup } from "./library.js"
 *
 * const seeded = setup.pipe(Actor.provide(Actor.system("library/test")))
 *
 * const program = Effect.gen(function* () {
 *   const report = yield* Replicas.converge(Library, {
 *     setup: seeded,
 *     schedules: 10,
 *     seed: 1,
 *   })
 *   console.log(report.text)
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const converge = <A = undefined>(
	model: Explore.ModelCommands,
	options: ConvergeOptions<A> = {}
): Effect.Effect<ConvergenceReport<A>, Diverged> =>
	Effect.gen(function* () {
		const k = options.replicas ?? 3
		const seed = options.seed ?? 0
		const count = options.schedules ?? 20
		const length = options.steps ?? 10
		const runShare = options.runShare ?? 60
		const groups = options.partition ?? defaultPartition(k)
		const names = options.commands ?? Object.keys(model.commands)
		const models = yield* Effect.forEach(names, (name) => {
			const command = model.commands[name]
			return command === undefined
				? Effect.die(new Error(`Replicas: no command "${name}" in the registry`))
				: Explore.modelOf(command, options.inputs?.[name])
		})

		const schedules: Array<Schedule<A>> = []
		for (let i = 0; i < count; i++) {
			const scheduleSeed = seed + i
			const schedule = yield* Effect.scoped(
				Effect.gen(function* () {
					const next = generator(scheduleSeed)
					const cluster = yield* make(model, options)
					if (groups !== false) yield* cluster.partition(groups)
					for (let s = 0; s < length; s++) {
						const replica = next(k)
						if (k === 1 || next(100) < runShare) {
							const ran = yield* drawRun(cluster, models, replica, next)
							if (ran !== undefined) continue
						}
						const peers = Array.from({ length: k }, (_, r) => r).filter(
							(r) => r !== replica && cluster.reachable(r, replica)
						)
						if (peers.length === 0) continue
						const from = peers[next(peers.length)]!
						const held = new Set((yield* cluster.events(replica)).map((event) => event.id))
						const lacking = (yield* cluster.events(from)).filter((event) => !held.has(event.id))
						// A random subset, closed downward by the sync.
						const ids = lacking.filter(() => next(2) === 0).map((event) => event.id)
						const delivery = (["parents-first", "children-first", "shuffled"] as const)[next(3)]!
						yield* cluster.sync(from, replica, { ids, delivery, seed: next(2 ** 31) })
					}
					yield* cluster.heal
					const quiescence = yield* cluster.quiesce
					const comparison = yield* cluster.compare
					if (!comparison.equal) {
						return yield* new Diverged({ seed: scheduleSeed, steps: [...cluster.steps], differences: comparison.differences })
					}
					const result = options.afterQuiescence === undefined ? undefined : yield* options.afterQuiescence(cluster, i)
					return { seed: scheduleSeed, steps: [...cluster.steps], quiescence, comparison, result } satisfies Schedule<A>
				})
			)
			schedules.push(schedule)
		}
		return { schedules, text: describe(schedules, k, groups) }
	})

/** A run of {@link converge} as text: what the schedules covered. */
const describe = (
	schedules: ReadonlyArray<Schedule<unknown>>,
	k: number,
	groups: ReadonlyArray<ReadonlyArray<number>> | false
): string => {
	const all = schedules.flatMap((schedule) => schedule.steps)
	const runs = all.filter((step) => step._tag === "Run")
	const accepted = runs.filter((step) => step.outcome._tag === "Accepted").length
	const syncs = all.filter((step) => step._tag === "Sync" && !step.blocked) as ReadonlyArray<Extract<Step, { _tag: "Sync" }>>
	const parked = syncs.reduce((sum, step) => sum + step.parked.length, 0)
	const partition = groups === false ? "no partition" : `partitioned ${describeStep({ _tag: "Partition", groups }).slice("partition ".length)} until healed`
	const sizes = schedules.map((schedule) => schedule.comparison.sizes[0] ?? 0)
	return `${schedules.length} schedules of ${k} replicas (${partition}) converged after quiescence: ${runs.length} commands (${accepted} accepted), ${syncs.length} sync steps, ${parked} deliveries parked before their parents; ${Math.min(...sizes)}–${Math.max(...sizes)} events per replica at the end`
}

// ============================================================================
// Rules under merge (V07, second half)
// ============================================================================

/**
 * One command run on a replica.
 *
 * @since 0.1.0
 * @experimental
 */
export type RunStep = Extract<Step, { _tag: "Run" }>

/**
 * @since 0.1.0
 * @experimental
 */
export interface UnderMergeOptions extends Omit<ConvergeOptions, "afterQuiescence" | "schedules"> {
	/** The most commands on each branch of the two-branch search (default 1). */
	readonly branch?: number
	/** The most branches the two-branch search explores (`Explore.run`'s budget, default 10 000). */
	readonly budget?: number
	/** Sampled schedules re-checked after convergence (default 20; 0 for none). */
	readonly schedules?: number
	/** The most down-sets enumerated per merged history for a stable rule (default 10 000). */
	readonly downSets?: number
}

/**
 * One side of a two-branch counterexample: the commands one replica ran, and the rule's answer there before the merge.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Branch {
	readonly replica: number
	readonly steps: ReadonlyArray<RunStep>
	readonly answer: unknown
}

/**
 * Where a rule fails after replicas merge.
 *
 * @since 0.1.0
 * @experimental
 */
export type MergeCounterexample =
	| {
			/**
			 * Two replicas start from the setup (the common past), each runs its
			 * branch alone, and a third receives both: the rule fails there.
			 */
			readonly _tag: "TwoBranches"
			/** The setup's events, in sequence order. */
			readonly past: ReadonlyArray<{ readonly id: string; readonly tag: string }>
			readonly branches: readonly [Branch, Branch]
			/** Where the merged replica fails the rule. */
			readonly failure: Rules.Failure
			/**
			 * The same commands on one store, `A`'s then `B`'s, up to and including
			 * the first that is not accepted: what coordination does instead.
			 */
			readonly sequential: ReadonlyArray<RunStep>
	  }
	| {
			/** A sampled schedule (see {@link converge}) after which the converged replicas fail the rule. */
			readonly _tag: "Schedule"
			readonly seed: number
			readonly steps: ReadonlyArray<Step>
			readonly failure: Rules.Failure
	  }

/**
 * How one rule fares under merge.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MergeResult {
	readonly rule: string
	readonly kind: Exclude<Kind, "sometimes">
	/** The rule's `underMerge` declaration, if any. */
	readonly declared: UnderMerge | undefined
	/** `"holds"`: no merge broke it; `"needsCoordination"`: one did (see `counterexample`). */
	readonly classification: UnderMerge
	readonly counterexample: MergeCounterexample | undefined
	/**
	 * Why the classification contradicts the declarations: a rule declared to
	 * hold broken under merge, or one declared to need coordination broken by commands all
	 * marked `offline: true` (`offlineCounterexample`).
	 */
	readonly contradiction: string | undefined
	/** For a rule declared `underMerge: "needsCoordination"`: a counterexample using only the commands marked `offline: true`, if one was found. */
	readonly offlineCounterexample: MergeCounterexample | undefined
}

/**
 * @since 0.1.0
 * @experimental
 */
export interface MergeReport {
	/** One per always or stable rule, in the model's order (sometimes rules are not about merging). */
	readonly results: ReadonlyArray<MergeResult>
	/** Pairs of branches merged by the two-branch search. */
	readonly pairs: number
	/** Sampled schedules re-checked after convergence. */
	readonly schedules: number
	/** The commands marked `offline: true`, in registry order. */
	readonly offline: ReadonlyArray<string>
	readonly text: string
}

/**
 * A rule whose classification under merge contradicts its `underMerge` or its commands' `offline` declarations.
 *
 * @since 0.1.0
 * @experimental
 */
export class UnderMergeContradicted extends Data.TaggedError("UnderMergeContradicted")<{
	readonly rule: string
	readonly report: MergeReport
}> {
	override get message(): string {
		return this.report.text
	}
}

/** First failures found, per rule index. */
type Found = Map<number, MergeCounterexample>

/** An event-id input from one run of a branch, as the same event on another: ids are per run, so they are translated. */
const translate = (input: unknown, ids: ReadonlyMap<string, string>): unknown =>
	typeof input === "object" && input !== null && !Array.isArray(input)
		? Object.fromEntries(
				Object.entries(input).map(([key, value]) => [key, typeof value === "string" ? (ids.get(value) ?? value) : value])
			)
		: input

/**
 * Runs an explored branch's commands on `replica`, translating event-id
 * inputs from the exploration's events to the replica's; stops after the
 * first command not accepted when `untilRefused`.
 */
const runBranch = (cluster: Cluster, replica: number, steps: ReadonlyArray<Explore.Step>, untilRefused = false) =>
	Effect.gen(function* () {
		const ids = new Map<string, string>()
		const ran: Array<RunStep> = []
		for (const step of steps) {
			const run = yield* cluster.run(replica, step.plan.command, translate(step.input, ids))
			ran.push(run)
			if (step.outcome._tag === "Accepted" && run.outcome._tag === "Accepted")
				step.outcome.events.forEach((event, i) => {
					const mine = (run.outcome as Extract<Explore.Outcome, { _tag: "Accepted" }>).events[i]
					if (mine !== undefined) ids.set(event.id, mine.id)
				})
			if (untilRefused && run.outcome._tag !== "Accepted") break
		}
		return ran
	})

/**
 * The two-branch search: every pair of sequential branches of up to
 * `branch` accepted commands from the setup (as `Explore.run` reaches them),
 * fewest commands first and two different branches before a branch paired
 * with itself; replica 0 runs one, replica 1 the other, replica 2 receives
 * both, and the open rules are checked there.
 */
const twoBranches = (
	model: Rules.RuleModel,
	rules: ReadonlyArray<AnyRule>,
	names: ReadonlyArray<string>,
	options: UnderMergeOptions
) =>
	Effect.gen(function* () {
		const found: Found = new Map()
		const registry = model.events
		/** The setup and the transport every cluster of the search is made with. */
		const placed = {
			...(options.setup === undefined ? {} : { setup: options.setup }),
			...(options.transport === undefined ? {} : { transport: options.transport }),
		}
		const exploration = yield* Explore.run(model, {
			depth: options.branch ?? 1,
			staleness: 0,
			commands: names,
			...(options.budget === undefined ? {} : { budget: options.budget }),
			...(options.inputs === undefined ? {} : { inputs: options.inputs }),
			...(options.setup === undefined ? {} : { setup: options.setup }),
		})
		const branches = exploration.sequences.filter(
			(steps) => steps.length > 0 && steps.every((step) => step.outcome._tag === "Accepted")
		)
		const pairs: Array<readonly [number, number]> = []
		for (let i = 0; i < branches.length; i++) for (let j = i; j < branches.length; j++) pairs.push([i, j])
		pairs.sort(
			([a, b], [c, d]) =>
				branches[a]!.length + branches[b]!.length - (branches[c]!.length + branches[d]!.length) ||
				Number(a === b) - Number(c === d) ||
				a - c ||
				b - d
		)
		let merged = 0
		for (const [i, j] of pairs) {
			if (found.size === rules.length) break
			merged++
			yield* Effect.scoped(
				Effect.gen(function* () {
					const cluster = yield* make(model, { replicas: 3, ...placed })
					const past = (yield* cluster.on(2, heldEvents(registry))).map((held) => ({ id: held.stored.id, tag: held.stored.tag }))
					const a = yield* runBranch(cluster, 0, branches[i]!)
					const b = yield* runBranch(cluster, 1, branches[j]!)
					yield* cluster.sync(0, 2)
					yield* cluster.sync(1, 2)
					const open = rules.map((rule, r) => [rule, r] as const).filter(([, r]) => !found.has(r))
					const failures = yield* cluster.on(
						2,
						Rules.failuresHere(open.map(([rule]) => rule), registry, options.downSets === undefined ? {} : { downSets: options.downSets })
					)
					for (const [index, failure] of failures.entries()) {
						if (failure === undefined) continue
						const [rule, r] = open[index]!
						const answerOn = (replica: number) => cluster.on(replica, Rules.answerHere(rule, failure.params))
						const sequential = yield* Effect.scoped(
							Effect.gen(function* () {
								const single = yield* make(model, { replicas: 1, ...placed })
								const first = yield* runBranch(single, 0, branches[i]!, true)
								if (first.some((step) => step.outcome._tag !== "Accepted")) return first
								return [...first, ...(yield* runBranch(single, 0, branches[j]!, true))]
							})
						)
						found.set(r, {
							_tag: "TwoBranches",
							past,
							branches: [
								{ replica: 0, steps: a, answer: yield* answerOn(0) },
								{ replica: 1, steps: b, answer: yield* answerOn(1) },
							],
							failure,
							sequential,
						})
					}
				})
			)
		}
		return { found, pairs: merged }
	})

/** Sampled schedules (see {@link converge}), the open rules re-checked on each converged cluster. */
const sampled = (
	model: Rules.RuleModel,
	rules: ReadonlyArray<AnyRule>,
	names: ReadonlyArray<string>,
	options: UnderMergeOptions,
	found: Found
) =>
	Effect.gen(function* () {
		const count = options.schedules ?? 20
		if (count === 0 || found.size === rules.length) return 0
		const registry = model.events
		const report = yield* converge(model, {
			...options,
			commands: names,
			schedules: count,
			afterQuiescence: (cluster) =>
				cluster.on(0, Rules.failuresHere(rules, registry, options.downSets === undefined ? {} : { downSets: options.downSets })),
		})
		for (const schedule of report.schedules) {
			schedule.result?.forEach((failure, r) => {
				if (failure !== undefined && !found.has(r))
					found.set(r, { _tag: "Schedule", seed: schedule.seed, steps: schedule.steps, failure })
			})
		}
		return report.schedules.length
	})

/** Both searches over `names`: the two-branch search first, then sampled schedules for what it did not break. */
const search = (
	model: Rules.RuleModel,
	rules: ReadonlyArray<AnyRule>,
	names: ReadonlyArray<string>,
	options: UnderMergeOptions
) =>
	Effect.gen(function* () {
		const { found, pairs } = yield* twoBranches(model, rules, names, options)
		const schedules = yield* sampled(model, rules, names, options, found)
		return { found, pairs, schedules }
	})

/**
 * Classifies each always and stable rule of `model` as holding under merge or
 * needing coordination (R4): two replicas that each run a branch of commands
 * from the setup and then merge (the two-branch search), and sampled
 * schedules of `k` replicas under a partition that heal and converge (see
 * {@link converge}), each re-check every rule on the merged store
 * (`Rules.failuresHere`). The first failure found is the rule's
 * counterexample. Then the declarations: a rule declared `underMerge: "holds"`
 * that needs coordination, or one declared `"needsCoordination"` that the commands
 * marked `offline: true` break on their own (the search re-run with only
 * them), is a contradiction. Never fails on a rule (see {@link checkUnderMerge});
 * fails with {@link Diverged} if replicas do not converge.
 *
 * **Example** (Which rules survive a merge)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Replicas } from "@causalog/testing/internal"
 * import { Library, setup } from "./library.js"
 *
 * const seeded = setup.pipe(Actor.provide(Actor.system("library/test")))
 *
 * const program = Effect.gen(function* () {
 *   const report = yield* Replicas.classify(Library, { setup: seeded, seed: 1 })
 *   for (const result of report.results) {
 *     console.log(result.rule, result.classification)
 *   }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const classify = (
	model: Rules.RuleModel,
	options: UnderMergeOptions = {}
): Effect.Effect<MergeReport, Diverged> =>
	Effect.gen(function* () {
		const names = options.commands ?? Object.keys(model.commands)
		const indexed = model.rules.flatMap((rule) => (rule.kind === "sometimes" ? [] : [rule]))
		const offline = names.filter((name) => model.commands[name]?.metadata.offline === true)
		const all = yield* search(model, indexed, names, options)

		const coordinated = indexed.filter((rule, r) => rule.underMerge === "needsCoordination" && all.found.has(r))
		const offlineFound: Found = new Map()
		if (coordinated.length > 0 && offline.length > 0) {
			const { found } = yield* search(model, coordinated, offline, options)
			for (const [i, counterexample] of found) offlineFound.set(indexed.indexOf(coordinated[i]!), counterexample)
		}

		const results = indexed.map((rule, r): MergeResult => {
			const counterexample = all.found.get(r)
			const offlineCounterexample = offlineFound.get(r)
			const contradiction =
				counterexample !== undefined && rule.underMerge === "holds"
					? `declared underMerge: "holds", but broken under merge`
					: offlineCounterexample !== undefined
						? `declared underMerge: "needsCoordination", but commands all marked offline: true (${commandsOf(offlineCounterexample).join(", ")}) break it under merge`
						: undefined
			return {
				rule: rule.name,
				kind: rule.kind as Exclude<Kind, "sometimes">,
				declared: rule.underMerge,
				classification: counterexample === undefined ? "holds" : "needsCoordination",
				counterexample,
				contradiction,
				offlineCounterexample,
			}
		})
		const partial = { results, pairs: all.pairs, schedules: all.schedules, offline }
		return { ...partial, text: describeMerge(partial, model, options) }
	})

/** The commands a counterexample runs, each once, in order. */
const commandsOf = (counterexample: MergeCounterexample): ReadonlyArray<string> => {
	const steps =
		counterexample._tag === "TwoBranches"
			? counterexample.branches.flatMap((branch) => branch.steps)
			: counterexample.steps.filter((step): step is RunStep => step._tag === "Run")
	return [...new Set(steps.map((step) => step.command))]
}

/**
 * {@link classify}, failing with {@link UnderMergeContradicted} on the first rule, in the model's order, whose classification contradicts its declarations.
 *
 * **Example** (Failing a test on a wrong declaration)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Replicas } from "@causalog/testing/internal"
 * import { Library, setup } from "./library.js"
 *
 * const seeded = setup.pipe(Actor.provide(Actor.system("library/test")))
 *
 * const program = Replicas.checkUnderMerge(Library, { setup: seeded, seed: 1 }).pipe(
 *   Effect.tap((report) => Effect.sync(() => console.log(report.text))),
 *   Effect.catchTag("UnderMergeContradicted", (error) =>
 *     Effect.die(new Error(`${error.rule}\n${error.message}`))
 *   )
 * )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const checkUnderMerge = (
	model: Rules.RuleModel,
	options: UnderMergeOptions = {}
): Effect.Effect<MergeReport, UnderMergeContradicted | Diverged> =>
	Effect.gen(function* () {
		const report = yield* classify(model, options)
		const failed = report.results.find((result) => result.contradiction !== undefined)
		return failed === undefined ? report : yield* new UnderMergeContradicted({ rule: failed.rule, report })
	})

// ============================================================================
// The under-merge report
// ============================================================================

/** Short names for ids: a tag's capitals, lower-cased, and a count per tag (`BookLoaned` → `bl1`). */
const aliases = () => {
	const names = new Map<string, string>()
	const counts = new Map<string, number>()
	const name = (id: string, tag: string): string => {
		const known = names.get(id)
		if (known !== undefined) return known
		const prefix = (tag.match(/[A-Z]/g) ?? [tag.charAt(0)]).join("").toLowerCase()
		const n = (counts.get(prefix) ?? 0) + 1
		counts.set(prefix, n)
		const alias = `${prefix}${n}`
		names.set(id, alias)
		return alias
	}
	/** A value with every known id replaced by its alias. */
	const show = (value: unknown): string => {
		const text = JSON.stringify(value) ?? String(value)
		return [...names].reduce((out, [id, alias]) => out.split(JSON.stringify(id)).join(alias).split(id).join(alias), text)
	}
	return { name, show }
}

/**
 * The report as text, after `docs/evaluation/2026-12-10-alchemy-domain-comparison.md`
 * §3.5: what was searched, then one line per rule (`✓` holds under merge,
 * `✗` needs coordination) with its declaration, the counterexample (the
 * common past, each replica's branch and the rule's answer there, the merged
 * answer, and what one store does with the same commands) and any
 * contradiction.
 */
const describeMerge = (
	report: Omit<MergeReport, "text">,
	model: Rules.RuleModel,
	options: UnderMergeOptions
): string => {
	const k = options.replicas ?? 3
	const groups = options.partition ?? defaultPartition(k)
	const partition = groups === false ? "no partition" : describeStep({ _tag: "Partition", groups })
	const lines = [
		`Under merge: ${report.pairs} pairs of branches of up to ${options.branch ?? 1} command${(options.branch ?? 1) === 1 ? "" : "s"} from the setup; ` +
			`${report.schedules} sampled schedules of ${k} replicas (${partition}, healed) re-checked after convergence`,
	]
	if (report.offline.length > 0) lines.push(`  offline: ${report.offline.join(", ")}`)
	const width = Math.max(0, ...report.results.map((result) => result.rule.length))
	const rules = new Map(model.rules.map((rule) => [rule.name, rule]))
	for (const result of report.results) {
		const declared = result.declared === undefined ? "" : ` (underMerge: ${result.declared})`
		const name = result.rule.padEnd(width)
		if (result.counterexample === undefined) lines.push(`  ✓ ${name}  ${result.kind}${declared}: holds under merge`)
		else {
			lines.push(`  ✗ ${name}  ${result.kind}${declared}: needs coordination`)
			lines.push(...describeCounterexample(result.counterexample, rules.get(result.rule)!))
		}
		if (result.contradiction !== undefined) {
			lines.push(`      ‼ contradiction: ${result.contradiction}`)
			if (
				result.offlineCounterexample !== undefined &&
				JSON.stringify(result.offlineCounterexample) !== JSON.stringify(result.counterexample)
			)
				lines.push(...describeCounterexample(result.offlineCounterexample, rules.get(result.rule)!))
		}
	}
	return lines.join("\n")
}

const describeCounterexample = (counterexample: MergeCounterexample, rule: AnyRule): ReadonlyArray<string> => {
	const { name, show } = aliases()
	const query = rule.over.name
	const failureLines = (failure: Rules.Failure, label: string): ReadonlyArray<string> => {
		const at = `${query} ${show(failure.params)}`
		return failure._tag === "Always"
			? [`      ${label.padEnd(13)} ${at} = ${show(failure.answer)}`]
			: [
					`      ${label.padEnd(13)} ${at}: before ${show(failure.before.answer)} over ${show(failure.before.sources)}, ` +
						`after ${show(failure.after.answer)} over ${show(failure.after.sources)}`,
				]
	}
	if (counterexample._tag === "Schedule") {
		return [
			`      schedule (seed ${counterexample.seed}):`,
			...counterexample.steps.map((step) => `        ${describeStep(step)}`),
			...failureLines(counterexample.failure, "converged"),
		]
	}
	for (const event of counterexample.past) name(event.id, event.tag)
	const run = (step: RunStep): string => {
		const outcome =
			step.outcome._tag === "Accepted"
				? step.outcome.events.map((event) => `${event.tag} ${name(event.id, event.tag)}`).join(", ")
				: step.outcome._tag === "Refused"
					? `refused: ${step.outcome.violations.map((violation) => violation._tag).join(", ")}`
					: "conflict"
		return `${step.command} ${show(step.input)}  → ${outcome}`
	}
	const [a, b] = counterexample.branches
	const branchLines = (branch: Branch, label: string) =>
		branch.steps.map(
			(step, i) =>
				`      ${(i === 0 ? label : "").padEnd(13)} ${run(step)}` +
				(i === branch.steps.length - 1 ? `    ${query} ${show(counterexample.failure.params)} = ${show(branch.answer)}` : "")
		)
	const pastLine = counterexample.past.map((event) => `${event.tag} ${name(event.id, event.tag)}`).join(" · ")
	const lines = [
		`      ${"common past".padEnd(13)} ${pastLine === "" ? "(empty)" : pastLine}`,
		...branchLines(a, "replica A"),
		...branchLines(b, "replica B"),
		...failureLines(counterexample.failure, "merged"),
	]
	const stopped = counterexample.sequential.find((step) => step.outcome._tag !== "Accepted")
	if (stopped !== undefined) {
		const reason =
			stopped.outcome._tag === "Refused"
				? `refused (${stopped.outcome.violations.map((violation) => violation._tag).join(", ")})`
				: "a conflict"
		lines.push(`      On one store, replica A's commands then replica B's: ${stopped.command} ${show(stopped.input)} is ${reason}.`)
	} else lines.push(`      On one store, replica A's commands then replica B's are all accepted too.`)
	return lines
}

// ============================================================================
// Transports agree (V11)
// ============================================================================

/**
 * What {@link agree} found: the convergence and under-merge reports, one per transport, in the order given.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Agreement {
	readonly transports: readonly [string, string]
	readonly convergence: readonly [ConvergenceReport, ConvergenceReport]
	readonly merge: readonly [MergeReport, MergeReport]
}

/** A convergence report as compared across transports: each schedule's steps and sizes, as text. */
const convergenceAnswer = (report: ConvergenceReport): ReadonlyArray<string> =>
	report.schedules.flatMap((schedule) => [
		`schedule ${schedule.seed}: ${schedule.comparison.sizes.join(", ")} events per replica`,
		...schedule.steps.map((step) => `  ${describeStep(step)}`),
	])

/** An under-merge report as compared across transports: its results, as JSON, and its text. */
const mergeAnswer = (report: MergeReport): string => JSON.stringify(report.results)

/**
 * {@link converge} and {@link classify} of `model` with `options`, under each
 * of two transports (`"merge"` and `SyncReplicas.transport()`, say): the same
 * schedules converge the same way, and each rule is classified the same, with
 * the same counterexample. Fails with {@link Diverged} when a transport's
 * replicas do not converge, or when the two answers differ: then `answers`
 * holds both (each transport's reports as text) and `differences` says where.
 *
 * **Example** (Comparing in-process merge with sync)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Replicas } from "@causalog/testing/internal"
 * import { SyncReplicas } from "@causalog/testing/sync"
 * import { Library, setup } from "./library.js"
 *
 * const seeded = setup.pipe(Actor.provide(Actor.system("library/test")))
 *
 * const program = Effect.gen(function* () {
 *   const transports = ["merge", SyncReplicas.transport()] as const
 *   const agreement = yield* Replicas.agree(Library, transports, { setup: seeded, seed: 1 })
 *   console.log(agreement.transports.join(" and "), "agree")
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const agree = (
	model: Rules.RuleModel,
	transports: readonly ["merge" | Transport, "merge" | Transport],
	options: Omit<UnderMergeOptions, "transport"> = {}
): Effect.Effect<Agreement, Diverged> =>
	Effect.gen(function* () {
		const [a, b] = [transportOf(transports[0]), transportOf(transports[1])]
		const names = [a.name, b.name === a.name ? `${b.name} (second)` : b.name] as const
		const run = (transport: Transport) =>
			Effect.gen(function* () {
				const convergence = yield* converge(model, { ...options, transport })
				const merged = yield* classify(model, { ...options, transport })
				return { convergence, merged }
			})
		const first = yield* run(a)
		const second = yield* run(b)

		const differences: Array<string> = []
		const one = convergenceAnswer(first.convergence)
		const two = convergenceAnswer(second.convergence)
		const at = one.findIndex((line, i) => line !== two[i])
		if (at >= 0 || one.length !== two.length) {
			const i = at >= 0 ? at : Math.min(one.length, two.length)
			differences.push(`convergence: ${names[0]} has ${JSON.stringify(one[i] ?? "(nothing)")}, ${names[1]} has ${JSON.stringify(two[i] ?? "(nothing)")}`)
		}
		const byRule = new Map(second.merged.results.map((result) => [result.rule, result]))
		for (const result of first.merged.results) {
			const other = byRule.get(result.rule)
			if (other === undefined) differences.push(`${result.rule}: classified under ${names[0]} only`)
			else if (other.classification !== result.classification)
				differences.push(`${result.rule}: ${result.classification} under ${names[0]}, ${other.classification} under ${names[1]}`)
			else if (JSON.stringify(other) !== JSON.stringify(result))
				differences.push(`${result.rule}: ${result.classification} under both, with different counterexamples or contradictions`)
		}
		if (differences.length === 0 && mergeAnswer(first.merged) !== mergeAnswer(second.merged))
			differences.push("under merge: the reports differ")
		if (differences.length > 0) {
			const answer = (side: typeof first) => [side.convergence.text, ...convergenceAnswer(side.convergence), side.merged.text].join("\n")
			return yield* new Diverged({
				seed: options.seed ?? 0,
				steps: [],
				differences,
				answers: { [names[0]]: answer(first), [names[1]]: answer(second) },
			})
		}
		return {
			transports: names,
			convergence: [first.convergence, second.convergence],
			merge: [first.merged, second.merged],
		} satisfies Agreement
	})
