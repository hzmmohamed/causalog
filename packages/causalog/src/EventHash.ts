import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { randomBytes } from "@noble/hashes/utils.js"
import { DateTime, Schema } from "effect"

import type { EventId } from "./GraphNode.js"

/**
 * Content-addressed event identity.
 *
 * An event's ID is the multibase-base32 encoding of the SHA-256 multihash of
 * its canonical content: `(tag, payload, occurredAt, resolved backlinks)`.
 * Because every backlink value is itself the content-address of a parent event,
 * an event's ID transitively commits to its entire causal history — the event
 * graph is an implicit **Merkle DAG**.
 *
 * Consequences that are now *contractual* rather than incidental:
 * - **Deterministic across stores.** The same event content produces the same
 *   ID in Postgres, SQLite, and memory — no coordination, no allocation.
 * - **Tamper-evident.** Altering any ancestor cascades a different ID up through
 *   every descendant. A recomputed hash that matches the claimed ID *proves*
 *   the event and its whole ancestry are intact.
 * - **Convergent, not deduplicated.** Two devices independently recording a
 *   bit-identical fact arrive at the same ID. That is correct: in event
 *   sourcing, witnessing the same fact and syncing that fact are indistinguishable.
 *
 * Identity of authorship is a *domain* concern, expressed through the
 * `actorAccountCreation` backlink on ACTOR events (and therefore folded into the
 * hash) — and deliberately absent from OBSERVATION events, whose author is
 * incidental to the fact. Authenticity of *transmission* (a per-writer signature
 * over this hash) is a separate, future concern that never touches identity.
 */

const MULTIBASE_BASE32_PREFIX = "b"
// multihash header for sha2-256 with a 32-byte digest: code 0x12, length 0x20
const MULTIHASH_SHA2_256 = 0x12
const MULTIHASH_LENGTH_32 = 0x20

// RFC 4648 base32 alphabet, lowercase (matches multibase 'b' — base32 lower, no padding)
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"

/**
 * Runtime shape of a content-addressed event id: a multibase 'b' prefix followed by lowercase RFC-4648 base32
 * (no padding) of the sha2-256 multihash. Its type is a plain string: the kit's `Id(tag)` and
 * `Id.existing(tag)` build on it and give an `EventId<Tag>`.
 *
 * @since 0.1.0
 * @experimental
 */
export const EventIdString = Schema.String.check(Schema.isPattern(/^b[a-z2-7]+$/)).annotate({
	identifier: "EventIdString",
	description: "Multibase-base32 (b-prefixed) content-addressed event id",
})

/**
 * The wire and persistence schema of an event id whose tag is not known: `EventIdString`, decoded as an
 * {@link EventId}. The id's brand is a type only, so what it decodes and encodes is the string.
 *
 * @since 0.1.0
 * @experimental
 */
export const EventIdSchema: Schema.Codec<EventId, string> = EventIdString.pipe(Schema.brand("EventId")).annotate({
	identifier: "EventId",
	title: "Content-Addressed Event ID",
	description: "Multibase-base32 (b-prefixed) SHA-256 multihash of the event's canonical content",
}) as unknown as Schema.Codec<EventId, string>

export type { EventId }

/**
 * Encode a byte array as lowercase RFC-4648 base32 (no padding).
 * Kept in-repo (rather than pulling a multiformats dependency) so the exact
 * same encoder runs on every platform — server, browser, and React Native —
 * guaranteeing byte-identical IDs. Divergence here would be silent and
 * catastrophic, so identity encoding is owned code, not a transitive dep.
 */
const base32LowerNoPad = (bytes: Uint8Array): string => {
	let bits = 0
	let value = 0
	let output = ""
	for (let i = 0; i < bytes.length; i++) {
		value = (value << 8) | bytes[i]!
		bits += 8
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
			bits -= 5
		}
	}
	if (bits > 0) {
		output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
	}
	return output
}

// ============================================================================
// Canonical form, version 1 (`docs/spec/event-id.md` §3)
// ============================================================================

/**
 * Why a value has no canonical form (`docs/spec/event-id.md` §3 rules 3–5, §6).
 *
 * @since 0.1.0
 * @experimental
 */
export const CanonicalRefusal = Schema.Literals([
	"U+0000",
	"lone surrogate",
	"non-finite number",
	"not NFC",
	"keys collide after NFC",
	"occurredAt not an integer",
	"malformed $personal commitment",
	"rev not a revision",
])
export type CanonicalRefusal = typeof CanonicalRefusal.Type

/**
 * A payload that has no canonical form (`docs/spec/event-id.md` §3, §6): a
 * string holding U+0000 or a lone surrogate, a non-finite number, or, at a
 * receiver, a string that is not NFC, a fractional `occurredAt`, a malformed
 * `$personal` commitment or a `rev` that is not a revision index. Raised by the
 * payload encode step of an append and by every store's replicated insert,
 * before any storage error can occur. `path` is a JSON Pointer into the event
 * (`/payload/...`) or into the encoded payload.
 *
 * @since 0.1.0
 * @public
 */
export class PayloadNotCanonical extends Schema.TaggedError<PayloadNotCanonical>()("PayloadNotCanonical", {
	reason: CanonicalRefusal,
	path: Schema.String,
}) {
	get message() {
		return `Payload not canonical: ${this.reason} at ${this.path === "" ? "/" : this.path}`
	}
}

/** JSON Pointer (RFC 6901) segment escaping. */
const pointerSegment = (key: string | number): string => String(key).replaceAll("~", "~0").replaceAll("/", "~1")

const hasLoneSurrogate = (s: string): boolean => {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i)
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = s.charCodeAt(i + 1)
			if (next >= 0xdc00 && next <= 0xdfff) {
				i++
				continue
			}
			return true
		}
		if (c >= 0xdc00 && c <= 0xdfff) return true
	}
	return false
}

/** §3 rule 5 (and rule 4 at a receiver): U+0000 and lone surrogates refused; NFC required when asked. */
const checkString = (s: string, path: string, requireNfc: boolean): void => {
	if (s.includes("\u0000")) throw new PayloadNotCanonical({ reason: "U+0000", path })
	if (hasLoneSurrogate(s)) throw new PayloadNotCanonical({ reason: "lone surrogate", path })
	if (requireNfc && s.normalize("NFC") !== s) throw new PayloadNotCanonical({ reason: "not NFC", path })
}

/** A JSON object as a schema encodes one: a plain object, not a class instance such as a `DateTime`. */
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false
	const proto = Object.getPrototypeOf(v)
	return proto === Object.prototype || proto === null
}

/**
 * The canonical form: JSON Canonicalization Scheme, RFC 8785 (JCS), with the
 * rules of `docs/spec/event-id.md` §3.
 *
 * - Members whose value is `undefined` are omitted; `null` is kept. An
 *   `undefined` array element is `null`.
 * - Members are sorted by UTF-16 code units (JavaScript's default `sort`).
 * - Numbers are ECMAScript `Number::toString` (`-0` as `0`); a non-finite
 *   number is refused.
 * - Strings are escaped as `JSON.stringify` escapes them (RFC 8785 §3.2.2.2);
 *   a string or key holding U+0000 or a lone surrogate is refused.
 *
 * Refusals throw {@link PayloadNotCanonical}. For every value without those, the
 * bytes are exactly what version 0 produced, so existing ids do not change
 * (§3 "Equivalence with today"). It does not normalise: strings are NFC'd by
 * the payload encode step ({@link normalizePayload}), and a stored payload is
 * hashed as given.
 *
 * **Example** (The canonical form of a payload)
 *
 * ```ts
 * import { canonicalStringify } from "causalog/store/authoring"
 *
 * export const text = canonicalStringify({ title: "Metis", isbn: "978-0000000000", note: undefined })
 * // '{"isbn":"978-0000000000","title":"Metis"}': members sorted, `undefined` left out
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const canonicalStringify = (value: unknown, path = ""): string => {
	if (value === null || value === undefined) return "null"
	if (typeof value === "boolean") return value ? "true" : "false"
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new PayloadNotCanonical({ reason: "non-finite number", path })
		return Object.is(value, -0) ? "0" : String(value)
	}
	if (typeof value === "string") {
		checkString(value, path, false)
		return JSON.stringify(value)
	}
	if (Array.isArray(value)) {
		return `[${value.map((v, i) => canonicalStringify(v, `${path}/${i}`)).join(",")}]`
	}
	if (typeof value === "object") {
		// Keys whose value is `undefined` are OMITTED, not emitted as null.
		//
		// This is what makes the hash survive serialization, and getting it wrong
		// cost a real event its identity. A command handler that builds
		// `{ routeNumber: params.routeNumber, … }` for an absent optional produces an
		// object with the key present and undefined. Hashing that emitted
		// `"routeNumber":null`; `JSON.stringify` then dropped the key on the way to
		// the server, so the stored content re-hashed to something else and the id
		// could never be verified again. `null` is kept, deliberately: it survives
		// JSON intact, so it is a real part of the content.
		const source = value as Record<string, unknown>
		const keys = Object.keys(source)
			.filter((k) => source[k] !== undefined)
			.sort()
		const entries = keys.map((k) => {
			const keyPath = `${path}/${pointerSegment(k)}`
			checkString(k, keyPath, false)
			return `${JSON.stringify(k)}:${canonicalStringify(source[k], keyPath)}`
		})
		return `{${entries.join(",")}}`
	}
	// Functions and symbols: what `JSON.stringify` makes of them in a member position.
	return JSON.stringify(value) ?? "null"
}

/**
 * The payload encode step's normalisation (`docs/spec/event-id.md` §3 rules 1,
 * 3–5), applied to a payload already encoded through its schema, before it is
 * hashed and stored: `undefined` members dropped and `undefined` array elements
 * `null`; every string, object keys included, NFC-normalised; U+0000, lone
 * surrogates and non-finite numbers refused with {@link PayloadNotCanonical};
 * two keys that become equal under NFC refused. Values that are not plain JSON
 * (a class instance a schema encodes to) are kept as they are.
 *
 * Only new appends pass through it: a stored payload is re-hashed as stored,
 * never re-normalised, so an old event with an NFD string keeps its id.
 */
export const normalizePayload = (value: unknown, path = ""): unknown => {
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new PayloadNotCanonical({ reason: "non-finite number", path })
		return value
	}
	if (typeof value === "string") {
		checkString(value, path, false)
		return value.normalize("NFC")
	}
	if (Array.isArray(value)) {
		return value.map((v, i) => (v === undefined ? null : normalizePayload(v, `${path}/${i}`)))
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {}
		for (const [key, v] of Object.entries(value)) {
			if (v === undefined) continue
			const keyPath = `${path}/${pointerSegment(key)}`
			checkString(key, keyPath, false)
			const nfcKey = key.normalize("NFC")
			if (Object.hasOwn(out, nfcKey)) throw new PayloadNotCanonical({ reason: "keys collide after NFC", path: keyPath })
			out[nfcKey] = normalizePayload(v, keyPath)
		}
		return out
	}
	return value
}

/** A well-formed `$personal` commitment value: `b` and the 52 base32 characters of a 32-byte digest. */
const COMMITMENT_PATTERN = /^b[a-z2-7]{52}$/

const checkReceived = (value: unknown, path: string): void => {
	if (value === null || value === undefined || typeof value === "boolean") return
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new PayloadNotCanonical({ reason: "non-finite number", path })
		return
	}
	if (typeof value === "string") return checkString(value, path, true)
	if (Array.isArray(value)) return value.forEach((v, i) => checkReceived(v, `${path}/${i}`))
	if (typeof value === "object") {
		const source = value as Record<string, unknown>
		if (Object.hasOwn(source, "$personal")) {
			const commitment = source["$personal"]
			if (
				Object.keys(source).length !== 1 ||
				typeof commitment !== "string" ||
				!COMMITMENT_PATTERN.test(commitment)
			) {
				throw new PayloadNotCanonical({ reason: "malformed $personal commitment", path })
			}
			return
		}
		for (const [key, v] of Object.entries(source)) {
			const keyPath = `${path}/${pointerSegment(key)}`
			checkString(key, keyPath, true)
			checkReceived(v, keyPath)
		}
	}
}

/**
 * Whether `value` (an encoded payload, or any JSON-like value) already has its
 * canonical form: every string and key NFC with no U+0000 and no lone
 * surrogate, every number finite. For generators (probes, laws, property
 * tests) that must draw only values an append accepts.
 */
export const isCanonicalValue = (value: unknown): boolean => {
	try {
		checkReceived(value, "")
		return true
	} catch (e) {
		if (e instanceof PayloadNotCanonical) return false
		throw e
	}
}

/**
 * The receiver's canonical-form checks (`docs/spec/event-id.md` §6), on an
 * event as sent, never re-encoded: the tag and every payload string and key
 * NFC with no U+0000 and no lone surrogate, every number finite, `occurredAt`
 * whole milliseconds, every `$personal` member a well-formed commitment, and
 * `rev`, when sent, a revision index (known or newer: a reader keeps a newer
 * revision encoded, it does not refuse it). Throws {@link PayloadNotCanonical}.
 *
 * A matching hash does not prove the writer followed §3; these checks do, so a
 * store never holds what the hub's Postgres `jsonb` would refuse.
 */
export const checkCanonical = (event: {
	readonly tag: string
	readonly payload: unknown
	readonly occurredAt: DateTime.Utc | number
	readonly rev?: number | undefined
}): void => {
	const millis = typeof event.occurredAt === "number" ? event.occurredAt : DateTime.toEpochMillis(event.occurredAt)
	if (!Number.isInteger(millis)) throw new PayloadNotCanonical({ reason: "occurredAt not an integer", path: "/occurredAt" })
	if (event.rev !== undefined && !(Number.isSafeInteger(event.rev) && event.rev >= 0)) {
		throw new PayloadNotCanonical({ reason: "rev not a revision", path: "/rev" })
	}
	checkString(event.tag, "/tag", true)
	checkReceived(event.payload, "/payload")
}

// ============================================================================
// Reserved payload members (`docs/spec/event-id.md` §2, §4, §5)
// ============================================================================

/**
 * Payload member names the id format reserves: `$nonce` (an occurrence tag's
 * nonce, §5) and `$personal` (a personal field's commitment, §4). The registry
 * declares them in the payload schemas it builds; a tag's own payload schema
 * may not use them.
 */
export const RESERVED_PAYLOAD_MEMBERS: ReadonlyArray<string> = ["$nonce", "$personal"]

/**
 * A personal field's value in the stored payload and the preimage
 * (`docs/spec/event-id.md` §4): `{ "$personal": "b" ‖ base32(SHA-256(salt ‖ UTF-8(canonical(value)))) }`.
 * `Personal.field` declares it in place of the field's schema.
 */
export const PersonalCommitmentSchema = Schema.Struct({
	$personal: Schema.String.check(Schema.isPattern(COMMITMENT_PATTERN)),
}).annotate({
	identifier: "PersonalCommitment",
	description: "A salted SHA-256 commitment to a personal field's encoded value",
})

/** The `$nonce` member of an occurrence tag's payload (§5): 16 bytes in multibase `b`. */
export const OccurrenceNonceSchema = Schema.String.check(Schema.isPattern(/^b[a-z2-7]{26}$/)).annotate({
	identifier: "OccurrenceNonce",
	description: "An occurrence tag's derived 16-byte nonce, multibase base32",
})

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

const concatBytes = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let offset = 0
	for (const p of parts) {
		out.set(p, offset)
		offset += p.length
	}
	return out
}

/**
 * A personal field's 16-byte salt (§4.1):
 * `HMAC-SHA256(seed, "ges/salt/v1" ‖ tag ‖ 0x00 ‖ fieldPath ‖ 0x00 ‖ indexInChain)[0..16]`,
 * where `fieldPath` is a JSON Pointer into the encoded payload and
 * `indexInChain` the event's position in its drafted chain.
 */
export const derivePersonalSalt = (seed: Uint8Array, tag: string, fieldPath: string, indexInChain: number): Uint8Array =>
	hmac(
		sha256,
		seed,
		concatBytes(utf8("ges/salt/v1"), utf8(tag), new Uint8Array([0]), utf8(fieldPath), new Uint8Array([0]), utf8(String(indexInChain)))
	).slice(0, 16)

/**
 * An occurrence tag's nonce (§4.1, §5), as the `$nonce` member's value:
 * `"b" ‖ base32lower_nopad(HMAC-SHA256(seed, "ges/nonce/v1" ‖ tag ‖ 0x00 ‖ indexInChain)[0..16])`,
 * where `indexInChain` is the event's position in its drafted chain. A retry
 * with the same seed derives the same nonce, so the same id.
 */
export const deriveOccurrenceNonce = (seed: Uint8Array, tag: string, indexInChain: number): string =>
	MULTIBASE_BASE32_PREFIX +
	base32LowerNoPad(
		hmac(sha256, seed, concatBytes(utf8("ges/nonce/v1"), utf8(tag), new Uint8Array([0]), utf8(String(indexInChain)))).slice(0, 16)
	)

/**
 * A command run's seed (§4.1): 32 random bytes, drawn once when the run starts
 * and kept across its conflict retries. Secret: never stored with the event and
 * never logged.
 */
export const drawCommandSeed = (): Uint8Array => randomBytes(32)

/**
 * The commitment that replaces a personal field's encoded value (§4):
 * `{ "$personal": "b" ‖ base32lower_nopad(SHA-256(salt ‖ UTF-8(canonical(value)))) }`.
 */
export const personalCommitment = (salt: Uint8Array, encodedValue: unknown): { readonly $personal: string } => ({
	$personal: MULTIBASE_BASE32_PREFIX + base32LowerNoPad(sha256(concatBytes(salt, utf8(canonicalStringify(encodedValue))))),
})

/**
 * The single source of event identity. Pure and deterministic.
 *
 * Computes the id format version 1 (`docs/spec/event-id.md`): the preimage
 * `{ tag, payload, occurredAt, backlinks }` in its canonical form
 * ({@link canonicalStringify}, JCS), hashed. The payload revision (`rev`) is
 * stored beside the event but never enters the preimage. Throws
 * {@link PayloadNotCanonical} for content the canonical form refuses (U+0000,
 * a lone surrogate, a non-finite number).
 *
 * **Example** (An event's id, from its content)
 *
 * ```ts
 * import { DateTime } from "effect"
 * import { hashEvent } from "causalog/store/authoring"
 *
 * const added = {
 *   tag: "BookAdded",
 *   payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
 *   occurredAt: DateTime.makeUnsafe("2026-12-14T09:00:00Z"),
 *   backlinks: {},
 * }
 *
 * export const id = hashEvent(added) // the same id on every store
 * export const same = hashEvent({ ...added, payload: { isbn: "978-0300078152", title: "Seeing Like a State" } }) === id // true
 * ```
 *
 * @param event.tag         The event tag (registry key).
 * @param event.payload     The payload as encoded through the event's `Schema`
 *                          and normalised by {@link normalizePayload} (a new
 *                          append), or as stored (a re-hash: never re-encoded).
 * @param event.occurredAt  When the fact occurred (part of the fact's identity).
 * @param event.backlinks   Resolved parent IDs, keyed by backlink name. Each
 *                          value is itself an {@link EventId}; this is what makes
 *                          the structure a Merkle DAG.
 *
 * @since 0.1.0
 * @experimental
 */
export const hashEvent = <Tag extends string = string>(event: {
	readonly tag: Tag
	readonly payload: unknown
	readonly occurredAt: DateTime.Utc
	readonly backlinks: Record<string, string>
}): EventId<Tag> => {
	// Sort backlink entries so key order cannot affect the hash.
	const sortedBacklinks = Object.keys(event.backlinks)
		.sort()
		.reduce<Record<string, string>>((acc, k) => {
			acc[k] = event.backlinks[k]!
			return acc
		}, {})

	// Whole milliseconds — the same "canonicalize to what a round trip preserves"
	// rule as `canonicalStringify`. `DateTime.now` keeps whatever the Clock
	// returns, and an NTP-corrected clock returns fractions (an offset of
	// `((T2-T1)+(T3-T4))/2` is typically x.5 ms); the ISO wire form carries ms
	// only. Hashing the fraction gave events ids their own stored content could
	// never reproduce. Truncation matches `Date`, which is what the wire decodes to.
	const canonical = canonicalStringify({
		tag: event.tag,
		payload: event.payload,
		occurredAt: Math.trunc(DateTime.toEpochMillis(event.occurredAt)),
		backlinks: sortedBacklinks,
	})

	const digest = sha256(new TextEncoder().encode(canonical))

	const multihash = new Uint8Array(digest.length + 2)
	multihash[0] = MULTIHASH_SHA2_256
	multihash[1] = MULTIHASH_LENGTH_32
	multihash.set(digest, 2)

	return (MULTIBASE_BASE32_PREFIX + base32LowerNoPad(multihash)) as EventId<Tag>
}

/**
 * Content-address an arbitrary canonical value — the same derivation
 * {@link hashEvent} uses, minus the event-shaped preimage.
 *
 * Used to key things that are *described* rather than *recorded*: a replication
 * scope's `filterKey`, for instance, where the point is that two descriptions of
 * the same scope produce the same key on every store, forever. Callers are
 * responsible for normalizing the value first (sorting arrays whose order is not
 * semantic); {@link canonicalStringify} only fixes the serialisation.
 *
 * **Example** (One key for two descriptions of one thing)
 *
 * ```ts
 * import { hashCanonical } from "causalog/store/authoring"
 *
 * const scope = hashCanonical({ tags: ["BookAdded", "BookLoaned"], since: 0 })
 *
 * export const same = hashCanonical({ since: 0, tags: ["BookAdded", "BookLoaned"] }) === scope // true: member order
 * export const other = hashCanonical({ since: 0, tags: ["BookLoaned", "BookAdded"] }) === scope // false: array order counts
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const hashCanonical = (value: unknown): string => {
	const digest = sha256(new TextEncoder().encode(canonicalStringify(value)))
	const multihash = new Uint8Array(digest.length + 2)
	multihash[0] = MULTIHASH_SHA2_256
	multihash[1] = MULTIHASH_LENGTH_32
	multihash.set(digest, 2)
	return MULTIBASE_BASE32_PREFIX + base32LowerNoPad(multihash)
}

// ============================================================================
// Widenings: a tagged id to the untagged `EventId`, and back
// ============================================================================
//
// One id type: `EventId<Tag>` names an id of a `Tag` event, and the untagged
// `EventId` (the wire's, the store's) is any event's. A tagged id is already an
// `EventId`, so the helpers below need no cast; they stay for the sync boundary,
// where they say which way an id goes.

/** A tagged event id, as the untagged `EventId` of the wire. */
export const toWireEventId = (id: EventId): EventId => id

/** A record of backlink ids, as untagged `EventId`s. */
export const toWireBacklinks = (backlinks: Record<string, EventId>): Record<string, EventId> => backlinks

/** A list of ids (flat ancestor ids), as untagged `EventId`s. */
export const toWireEventIds = (ids: Iterable<EventId>): ReadonlyArray<EventId> => [...ids]

/**
 * A decoded wire id, as an id of a tag not yet known. Its tag is recovered later by narrowing
 * (`getByIdAndTag`).
 */
export const fromWireEventId = (id: EventId): EventId => id
