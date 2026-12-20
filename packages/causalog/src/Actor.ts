/**
 * The `Actor`: who is running a command, and how they proved it (I02, DR-29;
 * `docs/architecture/authentication.md` §2.2–§2.4).
 *
 * The library owns the value ({@link Value}): the actor's kind, its principal
 * ids (`account` is the default principal, DR-40), its authentication context
 * (`method`, `strength`, `at`), the digests it presented, whom it acts for, its
 * identity facts (a lazy effect, evaluated at most once per request) and `app`,
 * the application's own type (what 0.1's `Actor.Service<A>()` held directly).
 *
 * The value lives in one slot of an Effect's environment. A command's `handle`
 * reads it with `yield*` on the application's typed key ({@link Service}),
 * which declares it. `Commands.run` always requires it: there is no implicit
 * anonymous, so running a command without an actor does not compile. The
 * pipeline removes it from the environment of requirements, which never read
 * the actor.
 *
 * Who builds it: the host's request context (the API package's middleware, the
 * Alchemy package's `serve`), from a transport; {@link system} for in-process
 * code (a job, a projector, a migration), which no transport can produce (a
 * decoded actor is never a system actor); {@link test} in fixtures.
 *
 * @example
 * ```ts
 * import { Actor, Commands } from "causalog"
 *
 * const AppActor = Actor.Service<{ readonly userId: string }>()
 *
 * const openCase = Command.make("OpenCase", {
 *   description: "Opens a case, by the actor.",
 *   offline: true,
 *   input: { title: S.String },
 *   emits: ["CaseOpened"],
 *   handle: (_input, chain) =>
 *     Effect.gen(function* () {
 *       const actor = yield* AppActor
 *       // `app` is there for a person and for a break-glass member, not for an anonymous or system actor.
 *       const by = actor.kind === "person" || actor.kind === "break-glass" ? actor.app.userId : actor.kind
 *       return chain.add("case", { tag: "CaseOpened", payload: { by }, backlinks: {} })
 *     }),
 * })
 *
 * Commands.run(openCase, { title: "…" }).pipe(Actor.provide(Actor.test({ userId: "u-1" })))
 * nightlyArchive.pipe(Actor.asSystem("archive-job"))
 * ```
 *
 * @module
 */
import { Context, DateTime, Deferred, Duration, Effect, Option, Schema as S } from "effect"

import {
	AuthenticationContext,
	Digest,
	type IdentityFacts,
	Principals,
	Strength,
	type Method,
	type Subject,
} from "./access/Subject.js"

export {
	AuthenticationContext,
	Digest,
	type IdentityFacts,
	type Kind,
	Method,
	Principals,
	Strength,
	type Subject,
} from "./access/Subject.js"

// The slot.

/** The key string of the actor's slot: one actor per context. */
export const key = "causalog/Actor"

/** The identifier of the `Actor` service in an Effect's environment. */
export type Identifier = {
	readonly "causalog/Actor": "causalog/Actor"
}

// The value.

interface Common<App> extends Subject<App> {
	readonly [TypeId]: typeof TypeId
}

/** An actor that authenticated through a transport; `app` is the application's type. */
export interface Person<App> extends Common<App> {
	readonly kind: "person"
}

/** A person acting under an emergency grant: recorded as such, distinguished by policies. */
export interface BreakGlass<App> extends Common<App> {
	readonly kind: "break-glass"
}

/** Nobody proved anything: no principal, strength `NONE`, no `app`. */
export interface Anonymous extends Common<undefined> {
	readonly kind: "anonymous"
}

/** In-process code acting as itself: a job, a projector, a migration. Built only by {@link system}. */
export interface System extends Common<undefined> {
	readonly kind: "system"
	/** The name the policy accepts it by (authorization §5.5, "declared system actor"). */
	readonly name: string
}

/**
 * The library's actor value. Narrow on `kind` to read `app`: only a person
 * (or a break-glass person) carries the application's type.
 */
export type Value<App = unknown> = Person<App> | BreakGlass<App> | Anonymous | System

const TypeId: unique symbol = Symbol.for("causalog/Actor/Value") as never
const systemActors = new WeakSet<object>()

/** Whether `u` is an actor value built by this module. */
export const isActor = (u: unknown): u is Value => typeof u === "object" && u !== null && TypeId in u

/**
 * Whether `actor` is a system actor built by {@link system} in this process.
 * An object shaped like one, or a decoded value, is not.
 */
export const isSystem = (actor: Value): actor is System => systemActors.has(actor)

// The service.

/**
 * The typed key of the actor's slot, with the application's type `A` as the
 * type of `app`. Every call returns a key for the same slot.
 */
export const Service = <A>(): Context.Service<Identifier, Value<A>> => Context.Service<Identifier, Value<A>>(key)

/** The slot itself, whatever the application's type: what the pipeline removes. */
export const Any: Context.Service<Identifier, Value<unknown>> = Service<unknown>()

/** Provides `actor` to `self`: in process, in a test, or in a host's middleware. */
export const provide =
	(actor: Value<any>) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Identifier>> =>
		Effect.provideService(self, Any, actor)

/** Runs `self` as the system actor `name` (see {@link system}). */
export const asSystem =
	(name: string) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Identifier>> =>
		provide(system(name))(self)

// Constructors.

const noIdentity: Effect.Effect<Option.Option<IdentityFacts>> = Effect.succeedNone
const epoch = DateTime.makeUnsafe(0)

/** Runs `effect` at most once, however many fibers read it; every reader gets the same result. */
const once = <A>(effect: Effect.Effect<A>): Effect.Effect<A> => {
	let started: Deferred.Deferred<A> | undefined
	return Effect.suspend(() => {
		if (started !== undefined) return Deferred.await(started)
		const deferred = Deferred.makeUnsafe<A>()
		started = deferred
		return Effect.flatMap(Effect.exit(effect), (exit) => Effect.andThen(Deferred.done(deferred, exit), exit))
	})
}

/** What {@link make} takes. */
export interface MakeOptions<App> {
	/** `person` (the default) or `break-glass`. */
	readonly kind?: "person" | "break-glass"
	readonly principals: Principals
	readonly authentication: {
		readonly method: Method
		readonly strength: Strength
		readonly at: DateTime.Utc
		readonly session?: string
		readonly key?: string
	}
	readonly presented?: ReadonlyArray<Digest>
	readonly actingFor?: Principals
	/**
	 * The identity facts, as an effect; the actor runs it at most once, the
	 * first time something reads `identity`. Without it, `identity` is `None`
	 * (principal resolution from identity facts is I04).
	 */
	readonly identity?: Effect.Effect<Option.Option<IdentityFacts>>
	readonly app: App
}

/** Builds a person (or break-glass) actor; the host's request context calls it once per request. */
export const make = <App>(options: MakeOptions<App>): Person<App> | BreakGlass<App> => ({
	[TypeId]: TypeId,
	kind: options.kind ?? "person",
	principals: options.principals,
	authentication: options.authentication,
	presented: options.presented ?? [],
	actingFor: options.actingFor,
	identity: options.identity === undefined ? noIdentity : once(options.identity),
	app: options.app,
})

/** The anonymous actor: no principal, strength `NONE`. Provided explicitly, never by default. */
export const anonymous: Anonymous = {
	[TypeId]: TypeId,
	kind: "anonymous",
	principals: {},
	authentication: { method: "NONE", strength: "NONE", at: epoch },
	presented: [],
	actingFor: undefined,
	identity: noIdentity,
	app: undefined,
}

/**
 * The system actor `name`: in-process code acting as itself. Only code that
 * imports this module can call it; no transport and no decoder produces one
 * ({@link isSystem} is false for anything else). It has no credential, so its
 * strength is `NONE`; policies accept it by kind and name.
 */
export const system = (name: string): System => {
	const actor: System = {
		[TypeId]: TypeId,
		kind: "system",
		name,
		principals: {},
		authentication: { method: "NONE", strength: "NONE", at: epoch },
		presented: [],
		actingFor: undefined,
		identity: noIdentity,
		app: undefined,
	}
	systemActors.add(actor)
	return actor
}

/**
 * A person for tests and fixtures: account `"test-account"`, a password
 * sign-in (`SINGLE`) at the epoch, with `app` and any field overridden.
 */
export const test = <App = undefined>(
	app?: App,
	overrides: Partial<Omit<MakeOptions<App>, "app">> = {}
): Person<App> | BreakGlass<App> =>
	make({
		principals: { account: "test-account" },
		authentication: { method: "PASSWORD", strength: "SINGLE", at: epoch },
		...overrides,
		app: app as App,
	})

// From a transport.

/**
 * The encoded actor a transport may carry, with `app` decoded by `app`:
 * a person or break-glass actor, or the anonymous one. There is no system
 * member, so decoding a system actor fails.
 */
export const schema = <App extends S.Top>(app: App) =>
	S.Union([
		S.Struct({
			kind: S.Literals(["person", "break-glass"]),
			principals: Principals,
			authentication: AuthenticationContext,
			presented: S.optionalKey(S.Array(Digest)),
			actingFor: S.optionalKey(Principals),
			app,
		}),
		S.Struct({ kind: S.Literal("anonymous") }),
	])

/**
 * Decodes an actor a transport carried (see {@link schema}). Its `identity`
 * is `None` until principal resolution (I04).
 */
export const decode =
	<App extends S.Top>(app: App) =>
	(input: unknown): Effect.Effect<Value<App["Type"]>, S.SchemaError, App["DecodingServices"]> =>
		Effect.map(S.decodeUnknownEffect(schema(app))(input), (decoded): Value<App["Type"]> => {
			// The union's members, named: TypeScript does not narrow the decoded type while `App` is generic.
			const wire = decoded as
				| { readonly kind: "anonymous" }
				| (Omit<MakeOptions<App["Type"]>, "identity" | "kind"> & { readonly kind: "person" | "break-glass" })
			if (wire.kind === "anonymous") return anonymous
			return make(wire)
		})

// Strength.

const order: Record<Strength, number> = { NONE: 0, BEARER: 1, SINGLE: 2, MULTI: 3, HARDWARE: 4 }

/** Whether `actor` authenticated with `strength` or stronger. */
export const atLeast = (actor: Subject<unknown>, strength: Strength): boolean =>
	order[actor.authentication.strength] >= order[strength]

/**
 * Whether `actor` authenticated within `duration` of now (the Effect `Clock`):
 * a step-up condition such as "a passkey within five minutes". An actor that
 * never authenticated (anonymous, system) authenticated at the epoch.
 */
export const within = (actor: Subject<unknown>, duration: Duration.Input): Effect.Effect<boolean> =>
	Effect.map(DateTime.now, (now) =>
		Duration.isLessThanOrEqualTo(DateTime.distance(actor.authentication.at, now), Duration.fromInputUnsafe(duration))
	)
