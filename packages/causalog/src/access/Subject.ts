/**
 * The subject of an access decision: what authorization receives about who
 * is acting (`docs/architecture/authorization.md` §5.2,
 * `docs/architecture/authentication.md` §2.2).
 *
 * The policy is typed by {@link Subject}, not by the `Actor` value itself, so
 * that authorization depends on the seven things it reads and nothing else:
 * the actor's kind, its principal ids, how it authenticated (method, strength,
 * when), the digests it presented, who it acts for, its identity facts and the
 * application's attributes. The library's `Actor` value satisfies it.
 *
 * This module holds the vocabulary both sides share (kinds, methods,
 * strengths, principals, digests) so that `Actor` and `Access` both build on
 * it without importing each other.
 *
 * @module
 */
import { Schema as S } from "effect"
import type { DateTime, Effect, Option } from "effect"

import { MARKER } from "./Secret.js"

/**
 * The kinds of actor, in the casing of {@link Method} and {@link Strength}:
 *
 * - `PERSON`: a principal that authenticated through a transport (an account,
 *   a device, a service key);
 * - `BREAK_GLASS`: a person acting under an emergency grant, recorded as such;
 * - `ANONYMOUS`: nobody proved anything; no principal;
 * - `SYSTEM`: in-process code (a job, a projector, a migration), never built
 *   from a transport.
 *
 * @since 0.1.0
 * @public
 */
export type Kind = "PERSON" | "BREAK_GLASS" | "ANONYMOUS" | "SYSTEM"

/** The kinds a transport may carry: every kind but `SYSTEM`. */
export const TransportKind = S.Literals(["PERSON", "BREAK_GLASS", "ANONYMOUS"])

/**
 * How the actor proved who it is. Policies should name a {@link Strength},
 * not a method; the method is kept for audit and for the step-up message.
 *
 * @since 0.1.0
 * @public
 */
export const Method = S.Literals([
	"NONE",
	"PASSWORD",
	"ONE_TIME_CODE",
	"MAGIC_LINK",
	"PASSKEY",
	"DEVICE_KEY",
	"SERVICE_KEY",
	"LINK_TOKEN",
	"EXTERNAL",
	"IMPERSONATION",
])
/** {@link Method}'s type. */
export type Method = typeof Method.Type

/**
 * Authentication strength, an ordered enum (authentication.md §2.3):
 *
 * - `NONE`: anonymous;
 * - `BEARER`: whoever holds a link token; no account was proved;
 * - `SINGLE`: one factor (a password, an emailed code or link, a device key
 *   unlocked without a local check);
 * - `MULTI`: two factors, or a device key unlocked by PIN or biometrics;
 * - `HARDWARE`: a passkey or a key in secure hardware with user verification.
 *
 * @since 0.1.0
 * @public
 */
export const Strength = S.Literals(["NONE", "BEARER", "SINGLE", "MULTI", "HARDWARE"])
/** {@link Strength}'s type. */
export type Strength = typeof Strength.Type

/**
 * A keyed digest of a secret or an attribute (a link token the request
 * presented, a verified address): never the value itself. What an event holds
 * in place of a `Secret` (authentication.md §3.2); its marker annotation is
 * how the domain lint (`DomainLint.secretFields`) tells it from a `string`.
 *
 * @since 0.1.0
 * @public
 */
export const Digest = S.String.pipe(S.brand("causalog/Digest")).annotate({ [MARKER]: "Digest" })
/** {@link Digest}'s type. */
export type Digest = typeof Digest.Type

/**
 * The actor's principal ids: ids of the root events the holder legs of
 * relations end at (authentication.md §2.2). All optional; none present is
 * an actor without a principal. `account` is the default principal (DR-40).
 *
 * @since 0.1.0
 * @public
 */
export const Principals = S.Struct({
	account: S.optionalKey(S.String),
	person: S.optionalKey(S.String),
	device: S.optionalKey(S.String),
	service: S.optionalKey(S.String),
})
/** {@link Principals}'s type. */
export type Principals = typeof Principals.Type

/**
 * How it was proved, for this session and this request (not an identity
 * fact, authentication.md §2.3), as a transport carries it: the method, the
 * strength, when, and the session and key it was proved with when there is
 * one. A decoded actor holds `at` as `Option.some` of it ({@link Subject}).
 *
 * @since 0.1.0
 * @public
 */
export const AuthenticationContext = S.Struct({
	method: Method,
	strength: Strength,
	at: S.DateTimeUtcFromString,
	session: S.optionalKey(S.String),
	key: S.optionalKey(S.String),
})
/** {@link AuthenticationContext}'s type. */
export type AuthenticationContext = typeof AuthenticationContext.Type

/**
 * Identity facts about the principal (an address verified, an account
 * suspended), folded from events at the request's position. Their schema is
 * the identity domain's; until then they are an open record.
 *
 * @since 0.1.0
 * @public
 */
export type IdentityFacts = { readonly [fact: string]: unknown }

/**
 * What authorization receives about who is acting. `Attributes` are the
 * application's own (the `Actor`'s `app` field).
 *
 * @since 0.1.0
 * @public
 */
export interface Subject<Attributes = unknown> {
	readonly kind: Kind
	readonly principals: Principals
	readonly authentication: {
		readonly method: Method
		readonly strength: Strength
		/** When the actor authenticated; `None` for an actor that never did (anonymous, system). */
		readonly at: Option.Option<DateTime.Utc>
		readonly session?: string | undefined
		readonly key?: string | undefined
	}
	readonly presented: ReadonlyArray<Digest>
	readonly actingFor: Principals | undefined
	/** Identity facts, a lazy effect evaluated at most once per request; `None` when there are none to read. */
	readonly identity: Effect.Effect<Option.Option<IdentityFacts>>
	readonly app: Attributes
}
