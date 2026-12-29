/**
 * What a registry says about itself (`docs/architecture/evolution.md` §2).
 *
 * Imported as a namespace: `Registry.define({ … })`, `Registry.optional("Tag")`,
 * `Registry.fingerprint(registry)`,
 * `Registry.describe(registry)`, `Registry.incompatibilities(previous, next)`,
 * `Registry.actorBacklinks(registry)`, `Registry.lint(registry)`.
 *
 * @since 0.1.0
 * @public
 */
import { hashCanonical, RESERVED_PAYLOAD_MEMBERS } from "./EventHash.js"
import type { EventId } from "./GraphNode.js"
import {
	actorPrincipalsOf,
	authoringOf,
	backlinkTargets,
	isOptionalBacklink,
	isRequiredFromNow,
	isUnionBacklink,
	type Authoring as AuthoringClass,
	type AuthoringOption as AuthoringDeclaration,
	type WriteRelation as DeclaredWriteRelation,
	type PrincipalKind as Principal,
	type AnyRegistry,
} from "./EventRegistry.js"

/**
 * Any registry: the bound of every function that takes one (`Memory.layer(registry: Registry.Any)`). What
 * `Registry.define` returns is a {@link DefinedRegistry} of its events, and satisfies it; so does a plain
 * `{ events }` object, such as a domain's slice of a model's registry.
 *
 * @since 0.1.0
 * @public
 */
export type Any = AnyRegistry

/**
 * The id of an event of tag `Tag` of registry `R`: `Registry.IdOf<typeof library, "BookAdded">` is
 * `EventId<"BookAdded">`, and a tag `R` does not have does not compile. For a type-only position; a value's
 * schema is the kit's `Id("BookAdded")`.
 *
 * @since 0.1.0
 * @public
 */
export type IdOf<R extends Any, Tag extends keyof R["events"] & string> = EventId<Tag>

/**
 * Who may author a tag: `"device"` or `"hub"` (the default).
 *
 * @since 0.1.0
 * @public
 */
export type Authoring = AuthoringClass

/**
 * How `define` takes a tag's authoring: `"device"`, `"hub"`, or `{ device: { relation, at } }`.
 *
 * @since 0.1.0
 * @public
 */
export type AuthoringOption<Key extends string = string> = AuthoringDeclaration<Key>

/**
 * A `"device"` tag's write relation: the relation's name and the backlink key of its anchor.
 *
 * @since 0.1.0
 * @public
 */
export type WriteRelation = DeclaredWriteRelation

/**
 * The kinds of principal an actor backlink is filled from: `account` (the default), `person`, `device`, `service`.
 *
 * @since 0.1.0
 * @public
 */
export type PrincipalKind = Principal

/**
 * The canonical description of one backlink: its target tags (sorted), whether
 * it is a union (declared with an array, even of one tag) and whether it is
 * required. A `"from-now"` backlink is required, from the revision it names
 * (`requiredFrom`); no other backlink has the member, so the fingerprint of a
 * registry without one is what it was before `"from-now"` existed.
 */
const describeBacklink = (definition: unknown): BacklinkDescription =>
	isRequiredFromNow(definition)
		? {
				targets: [...backlinkTargets(definition)].sort(),
				union: isUnionBacklink(definition),
				required: true,
				requiredFrom: definition.requiredFrom,
			}
		: {
				targets: [...backlinkTargets(definition)].sort(),
				union: isUnionBacklink(definition),
				required: !isOptionalBacklink(definition),
			}

/**
 * One backlink of a tag, as a registry describes it.
 *
 * @since 0.1.0
 * @public
 */
export interface BacklinkDescription {
	/** The tags it may point at, sorted. */
	readonly targets: ReadonlyArray<string>
	/** Declared with an array of targets, even of one tag. */
	readonly union: boolean
	readonly required: boolean
	/**
	 * A `"from-now"` backlink's: the payload revision from which events carry it
	 * (earlier ones may lack it). Absent on every other backlink.
	 */
	readonly requiredFrom?: number
}

/**
 * One tag of a registry, as it describes it.
 *
 * @since 0.1.0
 * @public
 */
export interface TagDescription {
	/** Its latest revision, from `.revisePayload` or a `"from-now"` backlink (0 for a tag never revised). */
	readonly revision: number
	/** Each backlink key, `.addBacklink` keys included. */
	readonly backlinks: Readonly<Record<string, BacklinkDescription>>
	/** Absent (`null`), or the tags that supersede it, sorted. */
	readonly deprecation: { readonly supersededBy: ReadonlyArray<string> } | null
	/**
	 * `"device"` for a tag a device may author; absent for a `"hub"` tag (the
	 * default), so the fingerprint of a registry that never says `"device"` is
	 * what it was before authoring classes existed.
	 */
	readonly authoring?: "device"
}

/**
 * What a registry accepts and writes, by tag: plain data, what {@link fingerprint} hashes.
 *
 * @since 0.1.0
 * @public
 */
export type RegistryDescription = Readonly<Record<string, TagDescription>>

/**
 * The canonical description of a registry, per tag:
 *
 * - its current payload revision: the index of the latest `.revisePayload` or
 *   `"from-now"` backlink (0 for a tag never revised). The schema itself is not described: a
 *   payload change is a revision, and the revision index is what stored
 *   events record;
 * - its backlinks: each key with its target tags (sorted), whether it is a
 *   union and whether it is required — `.addBacklink` keys included — and, for
 *   a `"from-now"` backlink, the revision it is required from;
 * - its deprecation: absent, or the tags that supersede it (sorted). The
 *   reason is prose and is not described;
 * - its authoring class, when it is `"device"` (a `"hub"` tag, the default,
 *   has no `authoring` member).
 *
 * Not described: the domain label, the description, path agreements
 * (checked on append, never stored) and backlink migrations (functions).
 * Plain JSON data, so a deploy can keep the previous one and compare
 * ({@link incompatibilities}).
 *
 * **Example** (Describing a return's backlinks)
 *
 * ```ts
 * import { Registry } from "causalog"
 * import { library } from "./library.js"
 *
 * const returned = Registry.describe(library)["BookReturned"]
 * console.log(returned?.revision, returned?.backlinks["loan"]?.targets) // 0 [ 'BookLoaned' ]
 * console.log(returned?.backlinks["loan"]?.required) // true
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const describe = (registry: Any): RegistryDescription =>
	Object.fromEntries(
		Object.entries(registry.events).map(([tag, definition]) => [
			tag,
			{
				revision: definition.revision ?? 0,
				backlinks: Object.fromEntries(
					Object.entries(definition.backlinks).map(([key, backlink]) => [key, describeBacklink(backlink)])
				),
				deprecation:
					definition.deprecation === undefined
						? null
						: { supersededBy: [...definition.deprecation.supersededBy].sort() },
				...(authoringOf(registry, tag) === "device" ? { authoring: "device" as const } : {}),
			},
		])
	)

/**
 * One actor backlink of a registry: a backlink the command pipeline fills from the running actor.
 *
 * @since 0.1.0
 * @public
 */
export interface ActorBacklink {
	readonly tag: string
	/** The backlink key (named for the role: `openedBy`, `invitedBy`). */
	readonly key: string
	/** The actor's principal it is filled from. */
	readonly principal: PrincipalKind
	/** The tags it may point at, sorted. */
	readonly targets: ReadonlyArray<string>
	/** The tag's authoring class. */
	readonly authoring: Authoring
}

/**
 * Every actor backlink of `registry`, by tag then key (`docs/architecture/authentication.md`
 * §3.4): what a policy derives "the actor's own acts" from, instead of a
 * list kept by hand, and what the hub checks against the authenticated caller
 * (`AuthorMismatched`).
 *
 * **Example** (Listing the backlinks filled from the actor)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 *
 * const desk = Registry.define({
 *   Desk: {
 *     MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
 *     CardIssued: {
 *       payload: {},
 *       backlinks: { member: "MemberRegistered", issuedBy: "MemberRegistered" },
 *       // `issuedBy` is filled from the running actor's account: the librarian who issued the card.
 *       actor: ["issuedBy"],
 *       oneFactPer: "content",
 *     },
 *   },
 * })
 *
 * console.log(Registry.actorBacklinks(desk).map(({ tag, key, principal }) => `${tag}.${key}: ${principal}`))
 * // [ 'CardIssued.issuedBy: account' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const actorBacklinks = (registry: Any): ReadonlyArray<ActorBacklink> =>
	Object.keys(registry.events)
		.sort()
		.flatMap((tag) =>
			actorPrincipalsOf(registry, tag).map(
				([key, principal]): ActorBacklink => ({
					tag,
					key,
					principal,
					targets: [...backlinkTargets(registry.events[tag]!.backlinks[key])].sort(),
					authoring: authoringOf(registry, tag),
				})
			)
		)

/**
 * A registry warning: legal, but probably not meant. `ActorOnObservation`: an
 * actor backlink on an observation. Actor backlinks belong on acts ("this
 * person opened the case"); an observation ("this reading was taken") reaches
 * its actor by path, and who recorded it is custody, outside the hash
 * (`docs/architecture/authentication.md` §3.4).
 *
 * @since 0.1.0
 * @public
 */
export type RegistryWarning =
	| {
			readonly _tag: "ActorOnObservation"
			readonly tag: string
			readonly key: string
			readonly message: string
	  }
	| {
			readonly _tag: "UnboundedField"
			readonly tag: string
			/** The field's path in the payload (`items[]` for an array's elements). */
			readonly path: string
			readonly kind: "string" | "array"
			readonly message: string
	  }

type SchemaNode = {
	readonly _tag: string
	readonly checks?: ReadonlyArray<unknown> | undefined
	readonly propertySignatures?: ReadonlyArray<{ readonly name: PropertyKey; readonly type: SchemaNode }>
	readonly elements?: ReadonlyArray<SchemaNode>
	readonly rest?: ReadonlyArray<SchemaNode>
	readonly types?: ReadonlyArray<SchemaNode>
}

/** Whether a check (or a group of checks) bounds a length from above. */
const boundsLength = (check: unknown): boolean => {
	if (typeof check !== "object" || check === null) return false
	const nested = (check as { checks?: unknown }).checks
	if (Array.isArray(nested) && nested.some(boundsLength)) return true
	const constraint = (check as { annotations?: { arbitraryConstraint?: { maxLength?: unknown } } }).annotations
		?.arbitraryConstraint
	return typeof constraint?.maxLength === "number" && Number.isFinite(constraint.maxLength)
}

/**
 * The string and array fields of a payload schema with no upper bound on their
 * length (`S.isMaxLength`, `S.isLengthBetween`, …), by path: what a malicious
 * device could make huge (threat model §4 row 14).
 */
const unboundedFields = (
	node: SchemaNode,
	path: string,
	depth = 0
): ReadonlyArray<{ readonly path: string; readonly kind: "string" | "array" }> => {
	if (depth > 16) return []
	const bounded = (node.checks ?? []).some(boundsLength)
	switch (node._tag) {
		case "String":
			return bounded ? [] : [{ path, kind: "string" }]
		case "Arrays":
			return [
				...(bounded || (node.rest ?? []).length === 0 ? [] : [{ path, kind: "array" as const }]),
				...(node.elements ?? []).flatMap((element, i) => unboundedFields(element, `${path}[${i}]`, depth + 1)),
				...(node.rest ?? []).flatMap((element) => unboundedFields(element, `${path}[]`, depth + 1)),
			]
		case "Objects":
			return (node.propertySignatures ?? []).flatMap((property) =>
				typeof property.name === "string" && !(depth === 0 && RESERVED_PAYLOAD_MEMBERS.includes(property.name))
					? unboundedFields(property.type, path === "" ? property.name : `${path}.${property.name}`, depth + 1)
					: []
			)
		case "Union":
			return (node.types ?? []).flatMap((member) => unboundedFields(member, path, depth + 1))
		default:
			return []
	}
}

/**
 * The registry's warnings, in tag order. `UnboundedField`: a string or array
 * field of a `"device"` tag's payload with no maximum length (threat model §4
 * row 14), which a modified device could fill until a fold breaks. A tag reads as an observation when no
 * tag backlinks it (a terminal tag), or when it is of authoring class
 * `"device"` with `"occurrence"` identity (each recording its own event: a
 * reading, not an act). A warning is not a refusal: `define` accepts the
 * registry, and a test or a deploy gate decides what to do with it.
 *
 * **Example** (Finding a device field with no maximum length)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 *
 * const desk = Registry.define({
 *   Desk: {
 *     // A desk's device records each visit; its note has no maximum length.
 *     VisitRecorded: { payload: { note: S.String }, oneFactPer: "occurrence", authoring: "device" },
 *   },
 * })
 *
 * console.log(Registry.lint(desk).map((warning) => `${warning._tag} ${warning.tag}`))
 * // [ 'UnboundedField VisitRecorded' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const lint = (registry: Any): ReadonlyArray<RegistryWarning> => {
	const targeted = new Set(
		Object.values(registry.events).flatMap((definition) =>
			Object.values(definition.backlinks).flatMap((backlink) => [...backlinkTargets(backlink)])
		)
	)
	return Object.keys(registry.events)
		.sort()
		.flatMap((tag) => {
			const definition = registry.events[tag]!
			const terminal = !targeted.has(tag)
			const device = authoringOf(registry, tag) === "device"
			const reading = device && definition.identity === "occurrence"
			const payload = (definition.currentPayload ?? definition.payload) as unknown as { readonly ast: SchemaNode }
			const unbounded = device
				? unboundedFields(payload.ast, "").map(
						({ path, kind }): RegistryWarning => ({
							_tag: "UnboundedField",
							tag,
							path,
							kind,
							message: `${tag}.${path} is ${kind === "string" ? "a string" : "an array"} with no maximum length on a "device" tag; a device could send it huge (bound it with S.isMaxLength)`,
						})
					)
				: []
			if (!terminal && !reading) return unbounded
			return [...unbounded, ...actorPrincipalsOf(registry, tag).map(
				([key]): RegistryWarning => ({
					_tag: "ActorOnObservation",
					tag,
					key,
					message: `${tag}.${key} is an actor backlink on what reads as an observation (${
						terminal ? "no tag backlinks it" : 'a "device" tag with "occurrence" identity'
					}); actor backlinks belong on acts, and an observation reaches its actor by path`,
				})
			)]
		})
}

/**
 * A stable hash of what a registry accepts and writes, independent of the
 * order its tags were registered in. The deployment manifest records it,
 * and the sync handshake will exchange it, so it changes only when a
 * deploy or a peer would care.
 *
 * It covers exactly {@link describe}. The description is a record keyed by
 * tag, so `canonicalStringify`'s sorted keys make registration order
 * irrelevant; the value is `hashCanonical` of `{ fingerprint: 1, tags }` (a
 * multibase sha2-256 string), where `1` is the version of this description.
 *
 * **Example** (Seeing a revision change the fingerprint)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 * import { library } from "./library.js"
 *
 * const revised = library.revisePayload("BookAdded", {
 *   payload: { title: S.String, isbn: S.String, pages: S.Number },
 *   upcast: (old) => ({ ...old, pages: 0 }),
 * })
 *
 * console.log(Registry.fingerprint(library) === Registry.fingerprint(library)) // true
 * console.log(Registry.fingerprint(library) === Registry.fingerprint(revised)) // false
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const fingerprint = (registry: Any): string => fingerprintOf(describe(registry))

/**
 * The {@link fingerprint} of the registry a description is of: what a hub
 * compares a device's recorded fingerprint with when it holds only the
 * description of a published build (a deploy's record), not the registry.
 *
 * **Example** (Fingerprinting a deploy's kept description)
 *
 * ```ts
 * import { Registry } from "causalog"
 * import { library } from "./library.js"
 *
 * // What a deploy kept: the description, plain JSON.
 * const kept = JSON.parse(JSON.stringify(Registry.describe(library))) as Registry.RegistryDescription
 *
 * console.log(Registry.fingerprintOf(kept) === Registry.fingerprint(library)) // true
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const fingerprintOf = (description: RegistryDescription): string =>
	hashCanonical({ fingerprint: 1, tags: description })

/**
 * What every finding list of causalog holds: a tag naming the kind of finding,
 * and a message in words. {@link Incompatibility}, {@link RegistryWarning},
 * `Model.ModelProblem`, `Model.ModelWarning`, `DomainLint.DomainFinding` and
 * `Deployment.Finding` each extend it, so a report can print any of them alike.
 *
 * @since 0.1.0
 * @public
 */
export interface Finding {
	readonly _tag: string
	readonly message: string
}

/**
 * Why a registry cannot follow another: what the previous one wrote that the
 * next one cannot read (`docs/architecture/evolution.md` §2).
 *
 * @since 0.1.0
 * @public
 */
export type Incompatibility =
	| { readonly _tag: "TagRemoved"; readonly tag: string; readonly message: string }
	| {
			readonly _tag: "RevisionLowered"
			readonly tag: string
			readonly from: number
			readonly to: number
			readonly message: string
	  }
	| { readonly _tag: "BacklinkRemoved"; readonly tag: string; readonly key: string; readonly message: string }
	| {
			readonly _tag: "BacklinkTargetRemoved"
			readonly tag: string
			readonly key: string
			readonly target: string
			readonly message: string
	  }
	| {
			readonly _tag: "RequiredFromNotAfterRevision"
			readonly tag: string
			readonly key: string
			readonly requiredFrom: number
			readonly deployed: number
			readonly message: string
	  }
	| {
			readonly _tag: "RequiredFromMoved"
			readonly tag: string
			readonly key: string
			readonly from: number
			/** The revision it is now required from, or `null` when it is now required of every event. */
			readonly to: number | null
			readonly message: string
	  }

/** A registry, or its description ({@link describe}), as it is plain data. */
const descriptionOf = (registry: Any | RegistryDescription): RegistryDescription => {
	const events = (registry as { readonly events?: unknown }).events
	// A description is tags to plain records; a tag named "events" in one holds a revision, a registry's events do not.
	return typeof events === "object" && events !== null && typeof (events as { readonly revision?: unknown }).revision !== "number"
		? describe(registry as Any)
		: (registry as RegistryDescription)
}

/**
 * What `next` cannot read of what a build of `previous` wrote, in tag order;
 * empty when `next` may follow `previous` (a deploy gate's registry check).
 * Each side is a registry or its description ({@link describe}): the deployed
 * side is usually the description a deploy kept, the wanted side the registry
 * in hand. The incompatibilities:
 *
 * - **a tag removed**: its stored events have no definition any more (removing
 *   a tag is never a registry change; it is `deprecate`);
 * - **a revision lowered**: events written at the later revision cannot be
 *   decoded (old readers never decode new shapes);
 * - **a backlink key removed**: stored events name it, and their ids hash it;
 * - **a backlink target removed**: a stored event may point at that tag;
 * - **a backlink required from now, from a deployed revision**
 *   (`RequiredFromNotAfterRevision`): a key newly required from revision `r`
 *   where `r` is at most the tag's deployed revision, so events already written
 *   at that revision would be malformed;
 * - **a backlink required from now, moved** (`RequiredFromMoved`): its `requiredFrom`
 *   changed, or it became required of every event (old events lack it).
 *
 * Adding tags, revisions, backlink keys (`.addBacklink`, `{ requiredFrom: "now" }`
 * ones with their bump included) or targets, turning a backlink required from now
 * optional, and deprecating, are compatible. The check reads descriptions only;
 * reading a history written under `previous` with `next` is the evolution law's
 * (`@causalog/testing`).
 *
 * **Example** (Checking that a new registry may follow the deployed one)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 * import { library } from "./library.js"
 *
 * const deployed = Registry.describe(library)
 * const next = library.revisePayload("BookAdded", {
 *   payload: { title: S.String, isbn: S.String, pages: S.Number },
 *   upcast: (old) => ({ ...old, pages: 0 }),
 * })
 *
 * console.log(Registry.incompatibilities(deployed, next)) // [] (a new revision may follow)
 * console.log(Registry.incompatibilities(next, library).map((found) => found._tag)) // [ 'RevisionLowered' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const incompatibilities = (
	previous: Any | RegistryDescription,
	next: Any | RegistryDescription
): ReadonlyArray<Incompatibility> => compare(descriptionOf(previous), descriptionOf(next))

const compare = (previous: RegistryDescription, next: RegistryDescription): ReadonlyArray<Incompatibility> => {
	const found: Array<Incompatibility> = []
	for (const tag of Object.keys(previous).sort()) {
		const was = previous[tag]!
		const is = next[tag]
		if (is === undefined) {
			found.push({
				_tag: "TagRemoved",
				tag,
				message: `${tag} was removed; stored ${tag} events could no longer be read (deprecate it instead)`,
			})
			continue
		}
		if (is.revision < was.revision)
			found.push({
				_tag: "RevisionLowered",
				tag,
				from: was.revision,
				to: is.revision,
				message: `${tag} is at payload revision ${is.revision}, below the deployed ${was.revision}; events written at revision ${was.revision} could no longer be decoded`,
			})
		for (const key of Object.keys(is.backlinks).sort()) {
			const after = is.backlinks[key]!
			const before = was.backlinks[key]
			if (after.requiredFrom !== undefined && before?.requiredFrom === undefined && after.requiredFrom <= was.revision)
				found.push({
					_tag: "RequiredFromNotAfterRevision",
					tag,
					key,
					requiredFrom: after.requiredFrom,
					deployed: was.revision,
					message: `${tag}.${key} is required from revision ${after.requiredFrom}, not after the deployed ${was.revision}; ${tag} events already written at revision ${was.revision} lack it`,
				})
		}
		for (const key of Object.keys(was.backlinks).sort()) {
			const before = was.backlinks[key]!
			const after = is.backlinks[key]
			if (after !== undefined && before.requiredFrom !== undefined) {
				const to = after.requiredFrom ?? (after.required ? null : undefined)
				if (to !== undefined && to !== before.requiredFrom)
					found.push({
						_tag: "RequiredFromMoved",
						tag,
						key,
						from: before.requiredFrom,
						to,
						message:
							to === null
								? `${tag}.${key} was required from revision ${before.requiredFrom} and is now required of every event; ${tag} events written before lack it`
								: `${tag}.${key} was required from revision ${before.requiredFrom} and is now from ${to}; stored ${tag} events were checked against ${before.requiredFrom}`,
					})
			}
			if (after === undefined) {
				found.push({
					_tag: "BacklinkRemoved",
					tag,
					key,
					message: `${tag}.${key} was removed; stored ${tag} events name it`,
				})
				continue
			}
			for (const target of before.targets)
				if (!after.targets.includes(target))
					found.push({
						_tag: "BacklinkTargetRemoved",
						tag,
						key,
						target,
						message: `${tag}.${key} no longer accepts ${target}; stored ${tag} events may point at one`,
					})
		}
	}
	return found
}

export {
	define,
	optional,
	RegistryInvalid,
	type RegistryProblem,
	type ActorDefinition,
	type BacklinkDefinition,
	type DomainsDefinition,
	type EventDefinition,
	type EventsOf,
	type OneFactPer,
} from "./RegistryDefine.js"
