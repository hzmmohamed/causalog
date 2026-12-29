/**
 * The `Actor`: who is running a command, and how they proved it (DR-29;
 * `docs/architecture/authentication.md` §2.2–§2.4).
 *
 * The library owns the value ({@link Value}): the actor's kind, its principal
 * ids (`account` is the default principal, DR-40), its authentication context
 * (`method`, `strength`, `at`), the digests it presented, whom it acts for, its
 * identity facts (a lazy effect, evaluated at most once per request) and `app`,
 * the application's own value, whose type the application declares.
 *
 * The value lives in one slot of an Effect's environment, whose type is
 * {@link Actor}: a command run without one reads `EventStore | Actor` in its
 * requirements. The application declares its actor as a class
 * ({@link Service}), a typed view of that one slot, and a command's `handle`
 * reads it through the class (`Librarian.app`, `Librarian.actor`). `Commands.run`
 * always requires it: there is no implicit anonymous, so running a command
 * without an actor does not compile. The pipeline removes it from the
 * environment of requirements, which never read the actor. {@link provide} and
 * {@link layer} put one in; the host's own plumbing of the slot (its key, the
 * untyped key, the transport's schema and decoder) is under {@link Host}.
 *
 * Who builds it: the host's request context (the API package's middleware, the
 * Alchemy package's `serve`), from a transport; {@link system} for in-process
 * code (a job, a projector, a migration), which no transport can produce (a
 * decoded actor is never a system actor); {@link test} in fixtures.
 *
 * **Example** (Reading the librarian in a command's handle)
 *
 * ```ts
 * import { Effect, Option, Schema as S } from "effect"
 * import { Actor, Commands, EventStore } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Command, library } from "./library.js"
 *
 * class Librarian extends Actor.Service<Librarian>()("Librarian", { app: S.Struct({ desk: S.String }) }) {}
 *
 * // `app` is there for a person and a break-glass member, not for an anonymous or system actor.
 * const desk = Effect.map(Librarian.app, Option.match({ onNone: () => "no desk", onSome: (app) => app.desk }))
 *
 * const RegisterAtDesk = Command.make("RegisterAtDesk", {
 *   description: "Registers a member under their name and the desk that registered them.",
 *   offline: true,
 *   input: { name: S.String },
 *   emits: ["MemberRegistered"],
 *   handle: (input, chain) =>
 *     Effect.map(desk, (at) => chain.add("member", { tag: "MemberRegistered", payload: { name: `${input.name}, ${at}` }, backlinks: {} })),
 * })
 *
 * const register = Effect.gen(function* () {
 *   const { ids } = yield* Commands.run(RegisterAtDesk, { name: "Mary" })
 *   const store = yield* EventStore.for(library)
 *   return (yield* store.getById(ids.member)).payload
 * })
 *
 * const asLibrarian = Librarian.provide(Actor.test({ app: { desk: "Main hall" } }))
 * Effect.runPromise(register.pipe(asLibrarian, Effect.provide(Memory.layer(library)))).then(console.log)
 * // { name: 'Mary, Main hall' }
 * ```
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Context, DateTime, Deferred, Duration, Effect, Layer, Option, Schema as S } from "effect"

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
const key = "causalog/Actor"

/**
 * The actor's slot in an Effect's environment: what `Commands.run` requires,
 * and what {@link provide} and {@link layer} remove.
 *
 * @since 0.1.0
 * @public
 */
export type Actor = {
	readonly "causalog/Actor": "causalog/Actor"
}

// The value.

interface Common<App> extends Subject<App> {
	readonly [TypeId]: typeof TypeId
}

/**
 * An actor that authenticated through a transport; `app` is the application's type.
 *
 * @since 0.1.0
 * @public
 */
export interface Person<App> extends Common<App> {
	readonly kind: "PERSON"
}

/**
 * A person acting under an emergency grant: recorded as such, distinguished by policies.
 *
 * @since 0.1.0
 * @public
 */
export interface BreakGlass<App> extends Common<App> {
	readonly kind: "BREAK_GLASS"
}

/**
 * Nobody proved anything: no principal, strength `NONE`, no `app`.
 *
 * @since 0.1.0
 * @public
 */
export interface Anonymous extends Common<undefined> {
	readonly kind: "ANONYMOUS"
}

/**
 * In-process code acting as itself: a job, a projector, a migration. Built only by {@link system}.
 *
 * @since 0.1.0
 * @public
 */
export interface System extends Common<undefined> {
	readonly kind: "SYSTEM"
	/** The name the policy accepts it by (authorization §5.5, "declared system actor"). */
	readonly name: string
}

/**
 * The library's actor value. Narrow on `kind` to read `app`: only a person
 * (or a break-glass person) carries the application's type.
 *
 * @since 0.1.0
 * @public
 */
export type Value<App = unknown> = Person<App> | BreakGlass<App> | Anonymous | System

const TypeId: unique symbol = Symbol.for("causalog/Actor/Value") as never
const systemActors = new WeakSet<object>()

/**
 * Whether `u` is an actor value built by this module.
 *
 * **Example** (Telling an actor from a look-alike)
 *
 * ```ts
 * import { Actor } from "causalog"
 *
 * console.log(Actor.isActor(Actor.test()), Actor.isActor({ kind: "PERSON" })) // true false
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const isActor = (u: unknown): u is Value => typeof u === "object" && u !== null && TypeId in u

/**
 * Whether `actor` is a system actor built by {@link system} in this process.
 * An object shaped like one, or a decoded value, is not.
 *
 * **Example** (Trusting only a system actor built in this process)
 *
 * ```ts
 * import { Actor } from "causalog"
 *
 * const importer = Actor.system("member-import")
 *
 * // A copy has the same fields, but this process did not build it.
 * console.log(Actor.isSystem(importer), Actor.isSystem({ ...importer })) // true false
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const isSystem = (actor: Value): actor is System => systemActors.has(actor)

// The service.

/** The slot itself, whatever the application's type: what the pipeline removes. */
const Any: Context.Service<Actor, Value<unknown>> = Context.Service<Actor, Value<unknown>>(key)

/**
 * What an instance of an actor class is, as a type: a view of the slot
 * ({@link Actor}), named by the class's name and its application's type, so
 * two actor classes are two requirements while providing either removes both.
 *
 * @since 0.1.0
 * @public
 */
export interface Instance<Name extends string, App> extends Actor {
	readonly "causalog/Actor/Class": { readonly name: Name; readonly app: App }
}

/**
 * Any actor class, whatever its name and application's type.
 *
 * @since 0.1.0
 * @public
 */
export type AnyClass = {
	readonly key: typeof key
	readonly actorName: string
	readonly appSchema: S.Top
	new (_: never): Instance<string, unknown>
}

/**
 * An actor class, as {@link Service} makes it: a typed view of the one actor
 * slot (its `key` is `"causalog/Actor"`, whatever the class), with the
 * application's type `App` as the type of `app`.
 *
 * - `app`: the application's value of the actor running the effect: `Some`
 *   for a person and a break-glass member, `None` for the anonymous and the
 *   system actors;
 * - `actor`: the whole actor value;
 * - `provide(actor)`: runs an effect as `actor` (the same slot as
 *   {@link provide}, so it removes every actor class from the requirements);
 * - `actorName`: the name the class was declared with;
 * - `appSchema`: the schema of `app`, which {@link Host}'s `schema` and
 *   `decode` read when given the class.
 *
 * As a key (`yield* Librarian`, `Context.make(Librarian, value)`), the class names
 * the slot itself ({@link Actor}), whatever the class. Only `app` and `actor`
 * require the class, so only a read through them is what `Model.make`'s
 * `actor` check sees: read the actor with `Librarian.actor`, not `yield* Librarian`.
 *
 * @since 0.1.0
 * @public
 */
export interface Class<Self, Name extends string, App extends S.Top>
	extends Context.Service<Actor, Value<App["Type"]>> {
	new (_: never): Instance<Name, App["Type"]>
	readonly key: typeof key
	readonly actorName: Name
	readonly appSchema: App
	readonly app: Effect.Effect<Option.Option<App["Type"]>, never, Self>
	readonly actor: Effect.Effect<Value<App["Type"]>, never, Self>
	readonly provide: (
		actor: Value<App["Type"]>
	) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Actor>>
}

/** The application's value of `actor`: there for a person and a break-glass member only. */
const appOf = <App>(actor: Value<App>): Option.Option<App> =>
	actor.kind === "PERSON" || actor.kind === "BREAK_GLASS" ? Option.some(actor.app) : Option.none()

/**
 * Declares the application's actor: a class that is a typed view of the one
 * actor slot, with `app` (a schema) as the type of the application's value.
 * One application declares one class per model (`Model.make`'s `actor`).
 *
 * **Example** (Declaring a librarian as the application's actor)
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { Actor } from "causalog"
 *
 * class Librarian extends Actor.Service<Librarian>()("Librarian", { app: S.Struct({ desk: S.String }) }) {}
 *
 * // The whole actor value: its kind, its principals, how it authenticated.
 * const account = Effect.map(Librarian.actor, (actor) => actor.principals.account)
 *
 * Effect.runPromise(account.pipe(Librarian.provide(Actor.test({ app: { desk: "Main hall" } })))).then(console.log)
 * // test-account
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const Service =
	<Self>() =>
	<const Name extends string, App extends S.Top>(
		name: Name,
		options: { readonly app: App }
	): Class<Self, Name, App> => {
		const Base = Context.Service<Actor, Value<App["Type"]>>()(key) as unknown as new (_: never) => object
		const actor = Effect.service(Any)
		class ActorClass extends Base {
			static readonly actorName = name
			static readonly appSchema = options.app
			static readonly actor = actor
			static readonly app = Effect.map(actor, appOf)
			static readonly provide = provide
		}
		return ActorClass as never
	}

/**
 * Provides `actor` to `self`: in process, in a test, or in a host's middleware.
 *
 * **Example** (Registering a member as a test person)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { library, MemberRegistered } from "./library.js"
 *
 * const register = Commands.run(MemberRegistered, { name: "Mary" }).pipe(Actor.provide(Actor.test()))
 *
 * Effect.runPromise(register.pipe(Effect.provide(Memory.layer(library)))).then(({ appended }) => console.log(appended.length))
 * // 1
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const provide =
	(actor: Value<any>) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Actor>> =>
		Effect.provideService(self, Any, actor)

/**
 * `actor` as a layer: for a host or a test that builds its environment from layers.
 *
 * **Example** (Building a test's environment from layers)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { library, MemberRegistered } from "./library.js"
 *
 * const environment = Layer.mergeAll(Memory.layer(library), Actor.layer(Actor.test()))
 *
 * Effect.runPromise(Commands.run(MemberRegistered, { name: "Mary" }).pipe(Effect.provide(environment))).then(
 *   ({ appended }) => console.log(appended.length)
 * )
 * // 1
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = (actor: Value<any>): Layer.Layer<Actor> => Layer.succeed(Any, actor)

/**
 * Runs `self` as the system actor `name` (see {@link system}).
 *
 * **Example** (Importing members as a job)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { library, MemberRegistered } from "./library.js"
 *
 * // In-process code acting as itself: no transport, no credential.
 * const importMembers = Commands.run(MemberRegistered, { name: "Mary" }).pipe(Actor.asSystem("member-import"))
 *
 * Effect.runPromise(importMembers.pipe(Effect.provide(Memory.layer(library)))).then(({ appended }) => console.log(appended.length))
 * // 1
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const asSystem =
	(name: string) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Actor>> =>
		provide(system(name))(self)

// Constructors.

const noIdentity: Effect.Effect<Option.Option<IdentityFacts>> = Effect.succeedNone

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

/**
 * What {@link make} takes.
 *
 * @since 0.1.0
 * @public
 */
export interface MakeOptions<App> {
	/** `PERSON` (the default) or `BREAK_GLASS`. */
	readonly kind?: "PERSON" | "BREAK_GLASS"
	readonly principals: Principals
	readonly authentication: {
		readonly method: Method
		readonly strength: Strength
		/** When the actor authenticated (the ceremony, not the request). */
		readonly at: DateTime.Utc
		readonly session?: string
		readonly key?: string
	}
	readonly presented?: ReadonlyArray<Digest>
	readonly actingFor?: Principals
	/**
	 * The identity facts, as an effect; the actor runs it at most once, the
	 * first time something reads `identity`. Without it, `identity` is `None`
	 * (principal resolution from identity facts is not built yet).
	 */
	readonly identity?: Effect.Effect<Option.Option<IdentityFacts>>
	readonly app: App
}

/**
 * Builds a person actor, or a break-glass one when `kind` is `BREAK_GLASS`;
 * the host's request context calls it once per request.
 *
 * **Example** (Building the person a request authenticated)
 *
 * ```ts
 * import { DateTime } from "effect"
 * import { Actor } from "causalog"
 *
 * const mary = Actor.make({
 *   principals: { account: "acc-mary" },
 *   authentication: { method: "PASSKEY", strength: "HARDWARE", at: DateTime.makeUnsafe("2026-12-14T09:00:00Z") },
 *   app: { desk: "Main hall" },
 * })
 *
 * console.log(mary.kind, mary.app.desk, Actor.atLeast(mary, "MULTI")) // PERSON Main hall true
 * ```
 *
 * @since 0.1.0
 * @public
 */
export function make<App>(options: MakeOptions<App> & { readonly kind: "BREAK_GLASS" }): BreakGlass<App>
export function make<App>(options: MakeOptions<App> & { readonly kind?: "PERSON" | undefined }): Person<App>
export function make<App>(options: MakeOptions<App>): Person<App> | BreakGlass<App>
export function make<App>(options: MakeOptions<App>): Person<App> | BreakGlass<App> {
	return {
		[TypeId]: TypeId,
		kind: options.kind ?? "PERSON",
		principals: options.principals,
		authentication: { ...options.authentication, at: Option.some(options.authentication.at) },
		presented: options.presented ?? [],
		actingFor: options.actingFor,
		identity: options.identity === undefined ? noIdentity : once(options.identity),
		app: options.app,
	}
}

/**
 * The anonymous actor: no principal, strength `NONE`. Provided explicitly, never by default.
 *
 * @since 0.1.0
 * @public
 */
export const anonymous: Anonymous = {
	[TypeId]: TypeId,
	kind: "ANONYMOUS",
	principals: {},
	authentication: { method: "NONE", strength: "NONE", at: Option.none() },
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
 *
 * **Example** (Naming the job that acts)
 *
 * ```ts
 * import { Actor } from "causalog"
 *
 * const importer = Actor.system("member-import")
 *
 * console.log(importer.kind, importer.name, importer.authentication.strength) // SYSTEM member-import NONE
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const system = (name: string): System => {
	const actor: System = {
		[TypeId]: TypeId,
		kind: "SYSTEM",
		name,
		principals: {},
		authentication: { method: "NONE", strength: "NONE", at: Option.none() },
		presented: [],
		actingFor: undefined,
		identity: noIdentity,
		app: undefined,
	}
	systemActors.add(actor)
	return actor
}

/**
 * What {@link test} takes: {@link MakeOptions}, every field optional.
 *
 * @since 0.1.0
 * @public
 */
export interface TestOptions<App> extends Partial<Omit<MakeOptions<App>, "app">> {
	/** The application's own value; `undefined` unless given. */
	readonly app?: App
}

/**
 * A person for tests and fixtures: account `"test-account"`, a password
 * sign-in (`SINGLE`) whose `authentication.at` is `Option.some` of the epoch
 * (1970-01-01T00:00:00Z), with any field of `options` overriding those. With
 * `kind: "BREAK_GLASS"`, a break-glass person.
 *
 * **Example** (Making a test person with the application's value)
 *
 * ```ts
 * import { Actor } from "causalog"
 *
 * const librarian = Actor.test({ app: { desk: "Main hall" } })
 * const onCall = Actor.test({ kind: "BREAK_GLASS" })
 *
 * console.log(librarian.principals.account, librarian.authentication.strength, librarian.app.desk)
 * // test-account SINGLE Main hall
 * console.log(onCall.kind) // BREAK_GLASS
 * ```
 *
 * @since 0.1.0
 * @public
 */
export function test<App = undefined>(options: TestOptions<App> & { readonly kind: "BREAK_GLASS" }): BreakGlass<App>
export function test<App = undefined>(options?: TestOptions<App> & { readonly kind?: "PERSON" | undefined }): Person<App>
export function test<App = undefined>(options?: TestOptions<App>): Person<App> | BreakGlass<App>
export function test<App = undefined>(options: TestOptions<App> = {}): Person<App> | BreakGlass<App> {
	return make<App>({
		principals: { account: "test-account" },
		authentication: { method: "PASSWORD", strength: "SINGLE", at: DateTime.makeUnsafe(0) },
		...options,
		app: options.app as App,
	})
}

// From a transport.

/**
 * The encoded actor a transport may carry, with `app` decoded by `app`:
 * a person or break-glass actor, or the anonymous one. There is no system
 * member, so decoding a system actor fails.
 */
function schema<App extends S.Top>(app: App | { readonly appSchema: App }) {
	return S.Union([
		S.Struct({
			kind: S.Literals(["PERSON", "BREAK_GLASS"]),
			principals: Principals,
			authentication: AuthenticationContext,
			presented: S.optionalKey(S.Array(Digest)),
			actingFor: S.optionalKey(Principals),
			app: "appSchema" in app ? app.appSchema : app,
		}),
		S.Struct({ kind: S.Literal("ANONYMOUS") }),
	])
}

/**
 * Decodes an actor a transport carried (see {@link Host}'s `schema`). Its
 * `identity` is `None` until principal resolution.
 */
const decode =
	<App extends S.Top>(app: App | { readonly appSchema: App }) =>
	(input: unknown): Effect.Effect<Value<App["Type"]>, S.SchemaError, App["DecodingServices"]> =>
		Effect.map(S.decodeUnknownEffect(schema<App>(app))(input), (decoded): Value<App["Type"]> => {
			// The union's members, named: TypeScript does not narrow the decoded type while `App` is generic.
			const wire = decoded as
				| { readonly kind: "ANONYMOUS" }
				| (Omit<MakeOptions<App["Type"]>, "identity" | "kind"> & { readonly kind: "PERSON" | "BREAK_GLASS" })
			if (wire.kind === "ANONYMOUS") return anonymous
			return make<App["Type"]>(wire)
		})

/**
 * The host's plumbing of the actor's slot, for code that carries an actor
 * between processes or reads the slot whatever the application's type (a
 * host's middleware, a sync hub, a test kit); an application names the slot by
 * {@link Actor} and reads it through its actor class ({@link Service}):
 *
 * - `key`: the slot's key string, `"causalog/Actor"`;
 * - `Any`: the slot's untyped key, whatever the application's type;
 * - `schema(app)`: the encoded actor a transport may carry, `app` decoded by
 *   `app`, a schema or an actor class (its `appSchema`) (a person or break-glass actor, or the anonymous one; no system
 *   member, so decoding a system actor fails);
 * - `decode(app)`: decodes such an actor; its `identity` is `None`.
 *
 * @since 0.1.0
 * @public
 */
export const Host = { key, Any, schema, decode } as const

// Strength.

const order: Record<Strength, number> = { NONE: 0, BEARER: 1, SINGLE: 2, MULTI: 3, HARDWARE: 4 }

/**
 * Whether `actor` authenticated with `strength` or stronger.
 *
 * **Example** (Asking for a second factor)
 *
 * ```ts
 * import { Actor } from "causalog"
 *
 * // A test person signed in with a password: `SINGLE`.
 * const librarian = Actor.test()
 *
 * console.log(Actor.atLeast(librarian, "SINGLE"), Actor.atLeast(librarian, "MULTI")) // true false
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const atLeast = (actor: Subject<unknown>, strength: Strength): boolean =>
	order[actor.authentication.strength] >= order[strength]

/**
 * Whether `actor` authenticated within `duration` of now (the Effect `Clock`):
 * a step-up condition such as "a passkey within five minutes". An actor that
 * never authenticated (anonymous, system) has no authentication time, so it is
 * never within any duration.
 *
 * **Example** (Requiring a recent sign-in)
 *
 * ```ts
 * import { DateTime, Effect } from "effect"
 * import { Actor } from "causalog"
 *
 * const program = Effect.gen(function* () {
 *   const now = yield* DateTime.now
 *   const fresh = Actor.test({ authentication: { method: "PASSKEY", strength: "HARDWARE", at: now } })
 *   // `Actor.test()` signed in at the epoch: long ago.
 *   return [yield* Actor.within(fresh, "5 minutes"), yield* Actor.within(Actor.test(), "5 minutes")]
 * })
 *
 * Effect.runPromise(program).then(console.log) // [ true, false ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const within = (actor: Subject<unknown>, duration: Duration.Input): Effect.Effect<boolean> =>
	Option.match(actor.authentication.at, {
		onNone: () => Effect.succeed(false),
		onSome: (at) =>
			Effect.map(DateTime.now, (now) =>
				Duration.isLessThanOrEqualTo(DateTime.distance(at, now), Duration.fromInputUnsafe(duration))
			),
	})
