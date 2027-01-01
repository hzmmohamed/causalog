/**
 * The errors the store service and its capabilities fail with, and the union
 * `append` fails with ({@link StoreError}).
 */
import { Data, Schema } from "effect"

/**
 * A backlink names an event that is neither stored nor earlier in the same
 * chain (contract rule 1). `id` is that parent; `append` also names the event
 * (`tag`) and the backlink key (`backlink`) that point at it. No store accepts
 * such an append and stores a shortened lineage.
 *
 * @since 0.1.0
 * @public
 */
export class CausalParentMissing extends Schema.TaggedError<CausalParentMissing>()(
	"CausalParentMissing",
	{
		id: Schema.String,
		tag: Schema.optional(Schema.String),
		backlink: Schema.optional(Schema.String),
	}
) {}

/**
 * A backlink names a stored event of a tag the registry does not declare for
 * that backlink key (`backlinkTargets`). `CausalParentMissing` says a parent
 * is there; this says it is the wrong kind. No store accepts such an append or
 * replicated insert, and a hub refuses such a chain with it (`chainId` and
 * `eventId` then name the chain and the event). Final: fix the backlink.
 *
 * @since 0.1.0
 * @public
 */
export class BacklinkTagInvalid extends Schema.TaggedError<BacklinkTagInvalid>()(
	"BacklinkTagInvalid",
	{
		eventTag: Schema.String,
		backlinkKey: Schema.String,
		targetId: Schema.String,
		actualTag: Schema.String,
		expectedTags: Schema.Array(Schema.String),
		/** On a hub's refusal of a submitted chain: the chain. */
		chainId: Schema.optional(Schema.String),
		/** On a hub's refusal of a submitted chain: the refused event. */
		eventId: Schema.optional(Schema.String),
	}
) {
	get message() {
		return `backlink "${this.backlinkKey}" on ${this.eventTag} names ${this.targetId}, tagged ${this.actualTag}, but only [${this.expectedTags.join(", ")}] is declared for that key`
	}
}

/**
 * An event recorded at or after the revision from which a `"from-now"` backlink
 * is required (`requiredFrom`; `docs/architecture/required-backlinks.md`) lacks
 * it. Its `rev` says a build that writes the key recorded it, so it is a
 * malformed new event, not an old one. Every store refuses such an append
 * (unreachable from typed code) and such a replicated insert. A backlink
 * migration also fails with it, without `rev` and `requiredFrom`, when an
 * event of the causal past it reads lacks a backlink its tag requires.
 *
 * @since 0.1.0
 * @public
 */
export class BacklinkMissing extends Schema.TaggedError<BacklinkMissing>()(
	"BacklinkMissing",
	{
		eventTag: Schema.String,
		backlinkKey: Schema.String,
		rev: Schema.optional(Schema.Number),
		requiredFrom: Schema.optional(Schema.Number),
	}
) {
	get message() {
		return this.rev === undefined || this.requiredFrom === undefined
			? `${this.eventTag} lacks its required backlink "${this.backlinkKey}"`
			: `${this.eventTag} recorded at revision ${this.rev} lacks backlink "${this.backlinkKey}", required from revision ${this.requiredFrom}`
	}
}

/**
 * The fields of a storage failure: what the store was doing (`message`), the
 * driver's own code when one was found along the cause chain (a SQLSTATE such
 * as `42P01`, a SQLite code such as `SQLITE_BUSY`, a Node code such as
 * `ECONNREFUSED`), and the driver's error itself (`cause`). Over a wire only
 * the tag and the message travel.
 */
const storageFailureFields = {
	message: Schema.optional(Schema.String),
	code: Schema.optional(Schema.String),
	cause: Schema.optional(Schema.Unknown),
}

/**
 * The store could not reach its storage: the connection was refused, lost or
 * never established, the server is shutting down or starting, or it has no
 * connection to spare. Nothing is wrong with the request: retry it later.
 * A key-value backing says so by throwing this class.
 *
 * @since 0.1.0
 * @public
 */
export class StorageUnreachable extends Schema.TaggedError<StorageUnreachable>()(
	"StorageUnreachable",
	storageFailureFields
) {}

/**
 * The storage was reached but could not do the work now: the statement lost a
 * deadlock or a serialization race, gave up waiting for a lock (Postgres
 * `55P03`), or SQLite answered `SQLITE_BUSY` (another connection holds the
 * lock). Running the same request again is expected to succeed: retry it.
 * A key-value backing says so by throwing this class.
 *
 * @since 0.1.0
 * @public
 */
export class StorageBusy extends Schema.TaggedError<StorageBusy>()("StorageBusy", storageFailureFields) {}

/**
 * The storage refused the statement: a constraint, a missing table, a syntax
 * error, a permission, a SQLite database locked by its own connection
 * (`SQLITE_LOCKED`), or anything a key-value backing threw that is not one of
 * the two retryable tags. Retrying repeats it: it is a bug or a layout
 * problem for an operator. A surface answers it as an internal error and
 * never sends its text.
 *
 * @since 0.1.0
 * @public
 */
export class StorageRejected extends Schema.TaggedError<StorageRejected>()(
	"StorageRejected",
	storageFailureFields
) {}

/**
 * Any failure of a store's storage, named by its cause: `StorageUnreachable`
 * and `StorageBusy` are worth retrying, `StorageRejected` is not. Catch them
 * all with `Effect.catchTags`, or one by its tag.
 *
 * @since 0.1.0
 * @public
 */
export type StorageFailure = StorageUnreachable | StorageBusy | StorageRejected

/**
 * A row the store holds does not decode as a record of the store's layout (a
 * value that is not JSON, a record that is not an event). `row` names it: the
 * key of a key-value store's record, or the event's id. Never a caller's
 * mistake: the storage was written by something other than this store, or
 * damaged. Like `StoredPayloadUndecodable`, an internal error.
 *
 * @since 0.1.0
 * @public
 */
export class StoredRowUndecodable extends Schema.TaggedError<StoredRowUndecodable>()(
	"StoredRowUndecodable",
	{
		row: Schema.String,
		detail: Schema.String,
		cause: Schema.optional(Schema.Unknown),
	}
) {
	get message() {
		return `Stored row ${this.row} does not decode: ${this.detail}`
	}
}

/**
 * Why a store would not delete an event (`Prunable.deleteEvents`).
 *
 * - `HAS_DESCENDANTS`: another stored event, outside the ids being deleted,
 *   has it in its causal past. Deleting it would leave that event pointing
 *   at nothing — the DAG's one guarantee (a backlink's parent is there) would
 *   break for every read, rule check and sync of it.
 * - `PENDING`: authored here and not yet synced (and not local-only). It
 *   exists nowhere else, so deleting it would lose data.
 * - `ABOVE_BACKUP_WATERMARK`: authored here and synced, but not yet below the
 *   hub's backup-safe watermark (`docs/architecture/operations.md` §1): the
 *   hub could still lose it in a restore, and only this device would hold it
 *   to offer again. Device stores only (memory, key-value, SQLite), which
 *   record the watermark (`SyncWatermark`).
 * - `NEGATES_HELD`: of a negating tag (`RetentionOptions.negatingTags`: a
 *   revocation, a return), and an event it backlinks stays held. Deleting it
 *   alone would make what it negates look live again, so a check it refused
 *   would pass.
 *
 * @since 0.1.0
 * @public
 */
export const DeletionRefusalReason = Schema.Literals([
	"HAS_DESCENDANTS",
	"PENDING",
	"ABOVE_BACKUP_WATERMARK",
	"NEGATES_HELD",
])
export type DeletionRefusalReason = Schema.Schema.Type<typeof DeletionRefusalReason>

/**
 * `deleteEvents` refused the call, and deleted nothing. Lists every refused
 * id with its reason, so a caller can drop them and try the rest again.
 *
 * @since 0.1.0
 * @public
 */
export class EventDeletionRefused extends Schema.TaggedError<EventDeletionRefused>()(
	"EventDeletionRefused",
	{
		refused: Schema.Array(Schema.Struct({ id: Schema.String, reason: DeletionRefusalReason })),
	}
) {
	get message() {
		return `refused to delete ${this.refused.length} event(s): ${this.refused
			.slice(0, 5)
			.map((r) => `${r.id} (${r.reason})`)
			.join(", ")}`
	}
}

/**
 * An append given `validatedAgainst` found an event that one of the context's
 * pinned reads matches stored after the context was captured: what the
 * caller decided on changed. `reads` names the context's pinned reads (the
 * keys it was captured under), `expectedSequence` is the context's sequence
 * and `actualSequence` the newest such event's. Nothing was appended. A
 * command retries on it (`retryOnConflict`); one that outlives its retries
 * fails with `AppendConflicted`. Its row:
 * https://hzmmohamed.github.io/causalog/reference/errors#contextchanged
 *
 *     store.append(chain, { validatedAgainst: context }).pipe(
 *       Effect.catchTag("ContextChanged", (changed) => …)
 *     )
 *
 * @since 0.1.0
 * @public
 */
export class ContextChanged extends Schema.TaggedError<ContextChanged>()("ContextChanged", {
	reads: Schema.Array(Schema.String),
	expectedSequence: Schema.Number,
	actualSequence: Schema.Number,
}) {
	override get message(): string {
		return `The context captured for ${this.reads.join(", ") || "its reads"} changed before the append: an event it pins was stored at sequence ${this.actualSequence}, after ${this.expectedSequence}`
	}
}


/**
 * A store that does not migrate (opened with `layout: "check"`, or Postgres's
 * serverless store) found the event table's layout missing or older than its
 * code's, and the deploy step had not migrated it in time. Run the deploy
 * step's migration (`Postgres.migrate`), or start the service that owns the
 * store's layout, then retry.
 *
 * @since 0.1.0
 * @public
 */
export class StoreLayoutNotMigrated extends Schema.TaggedError<StoreLayoutNotMigrated>()(
	"StoreLayoutNotMigrated",
	{
		table: Schema.String,
		expectedLayout: Schema.Number,
	}
) {
	get message() {
		return `Event store table "${this.table}" is not at layout ${this.expectedLayout}: waiting for a service that owns it to migrate`
	}
}

/**
 * The store holds no event with this id, or none the caller may read: the two
 * are answered alike on purpose, so the answer says nothing about what another
 * caller wrote. Over sync, a hub's `FetchEvent` answers it too.
 *
 * @since 0.1.0
 * @public
 */
export class EventNotFound extends Schema.TaggedError<EventNotFound>()("EventNotFound", {
	id: Schema.String,
}) {
	get message() {
		return `No event ${this.id} here: check the id, or sync the store that wrote it first`
	}
}

/**
 * The store holds the event, but of another tag than the one the read asked
 * for (`getById(id, tag)`). The id is from another kind of event: check where
 * it came from.
 *
 * @since 0.1.0
 * @public
 */
export class EventTagMismatched extends Schema.TaggedError<EventTagMismatched>()("EventTagMismatched", {
	id: Schema.String,
	expectedTag: Schema.String,
	actualTag: Schema.String,
}) {
	get message() {
		return `Event ${this.id} is a ${this.actualTag}, not a ${this.expectedTag}`
	}
}

/**
 * StoredPayloadUndecodable - A stored event's payload does not decode with the
 * registry this build carries.
 *
 * Never a user mistake: it means a release changed an event's schema in a way
 * its stored rows no longer satisfy (an in-place edit where a `revisePayload`
 * was needed). Raised as a defect so it cannot be mistaken for "no data", and
 * named so whoever catches it can say which event and why.
 *
 * @since 0.1.0
 * @public
 */
export class StoredPayloadUndecodable extends Schema.TaggedError<StoredPayloadUndecodable>()(
	"StoredPayloadUndecodable",
	{
		eventId: Schema.String,
		tag: Schema.String,
		detail: Schema.String,
	}
) {
	get message() {
		return `Stored ${this.tag} ${this.eventId} does not decode with this build's schema: ${this.detail}`
	}
}
/**
 * StoreRegistryMismatched - `EventStore.for(registry)` (or a view's `for`) was
 * given a registry with an event the store's registry does not declare, or
 * declares with another definition.
 *
 * A bug in the program's wiring: the typed store's reads would not be what
 * its types say, so it is raised as a defect instead of handing out the store.
 *
 * @since 0.1.0
 * @public
 */
export class StoreRegistryMismatched extends Schema.TaggedError<StoreRegistryMismatched>()(
	"StoreRegistryMismatched",
	{
		service: Schema.String,
	}
) {
	get message() {
		// The service key is `causalog/<Name>`; the call is named by the class.
		const name = this.service.slice(this.service.lastIndexOf("/") + 1)
		return `${name}.for(registry): the store's registry does not declare every event of the given registry (with the same definition)`
	}
}
/**
 * ContentAddressMismatched - A replicated event's content does not hash to its ID.
 *
 * With content-addressed event IDs, an event's ID *is* the hash of its canonical
 * content. When pulling an event from a remote (untrusted) peer, we recompute
 * the hash from the received content and require it to equal the requested ID.
 * A mismatch means the peer sent tampered or corrupted data — the event is
 * rejected rather than stored.
 *
 * This is the trust boundary: local reads trust the store, but data crossing
 * the network is cryptographically verified against its own address.
 *
 * @since 0.1.0
 * @public
 */
export class ContentAddressMismatched extends Schema.TaggedError<ContentAddressMismatched>()(
	"ContentAddressMismatched",
	{
		requested: Schema.String,
		computed: Schema.String,
	}
) {
	get message() {
		return `Content-address mismatch: requested ${this.requested} but content hashes to ${this.computed}`
	}
}

/**
 * An event breaks one of its tag's path agreements (`agree`): two backlink
 * paths that must reach the same event reach different ones. `violations`
 * names each: the event's tag, the two paths and the ids they resolved to.
 * An append fails with it, and a hub refuses a submitted chain with it
 * (`eventId` then names the event, `chainId` its chain). Final.
 *
 * @since 0.1.0
 * @public
 */
export class PathAgreementViolated extends Schema.TaggedError<PathAgreementViolated>()(
	"PathAgreementViolated",
	{
		violations: Schema.Array(
			Schema.Struct({
				eventTag: Schema.String,
				pathA: Schema.String,
				pathB: Schema.String,
				resolvedA: Schema.String,
				resolvedB: Schema.String,
			})
		),
		chainId: Schema.optional(Schema.String),
		eventId: Schema.optional(Schema.String),
	}
) {
	get message() {
		const details = this.violations
			.map((v) => `${v.eventTag}: ${v.pathA} (${v.resolvedA}) ≠ ${v.pathB} (${v.resolvedB})`)
			.join("; ")
		return `Path agreement violated: ${details}`
	}
}

/**
 * An append tried to emit an event whose tag the registry has deprecated
 * (`EventRegistry.deprecate`). Deprecated events stay readable — stored and
 * replicated ones decode, and projectors still subscribe to them — but nothing
 * may write a new one. The type level already rejects the tag in
 * `DraftEventChain` and `emits`; this is the runtime backstop for
 * chains built around the types.
 *
 * @since 0.1.0
 * @public
 */
export class DeprecatedEventEmitted extends Schema.TaggedError<DeprecatedEventEmitted>()(
	"DeprecatedEventEmitted",
	{
		tag: Schema.String,
		reason: Schema.String,
		supersededBy: Schema.Array(Schema.String),
	}
) {
	get message() {
		const instead =
			this.supersededBy.length > 0 ? ` Emit ${this.supersededBy.join(" or ")} instead.` : ""
		return `${this.tag} is deprecated and can no longer be emitted: ${this.reason}.${instead}`
	}
}

/**
 * The `migrate` of a backlink added by `EventRegistry.addBacklink` failed for
 * a stored event that predates the key (`eventId`, of `tag`; the key is
 * `key`). `detail` is what it failed with, and `cause` the value itself. The
 * read fails with it: fix the `migrate`, since every replica runs the same one
 * over the same past.
 *
 * @since 0.1.0
 * @public
 */
export class BacklinkMigrationThrew extends Schema.TaggedError<BacklinkMigrationThrew>()(
	"BacklinkMigrationThrew",
	{
		eventId: Schema.String,
		tag: Schema.String,
		key: Schema.String,
		detail: Schema.String,
		cause: Schema.optional(Schema.Unknown),
	}
) {
	get message() {
		return `The migrate of backlink "${this.key}" failed for ${this.tag} ${this.eventId}: ${this.detail}. Fix the migrate passed to addBacklink`
	}
}

/**
 * Why a `migrate` answer was refused: it is not an event id (`notAnId`), it
 * names an event outside the event's causal past (`outsideCausalPast`), or an
 * event of a tag the backlink does not target (`wrongTag`).
 */
export const BacklinkMigrationAnswerReason = Schema.Literals(["notAnId", "outsideCausalPast", "wrongTag"])
export type BacklinkMigrationAnswerReason = Schema.Schema.Type<typeof BacklinkMigrationAnswerReason>

/**
 * The `migrate` of a backlink added by `EventRegistry.addBacklink` answered
 * something the backlink cannot name for the stored event `eventId` (of `tag`;
 * the key is `key`): `reason` says why, and `answer` is what it returned. A
 * migrated backlink must name an event in the event's causal past, of the
 * target tag, so every replica derives the same one. Fix the `migrate`.
 *
 * @since 0.1.0
 * @public
 */
export class BacklinkMigrationAnswerRejected extends Schema.TaggedError<BacklinkMigrationAnswerRejected>()(
	"BacklinkMigrationAnswerRejected",
	{
		eventId: Schema.String,
		tag: Schema.String,
		key: Schema.String,
		reason: BacklinkMigrationAnswerReason,
		answer: Schema.String,
	}
) {
	get message() {
		const why =
			this.reason === "notAnId"
				? "is not an event id"
				: this.reason === "outsideCausalPast"
					? "is not in the event's causal past"
					: "is not of a tag the backlink targets"
		return `The migrate of backlink "${this.key}" for ${this.tag} ${this.eventId} answered ${this.answer}, which ${why}. Fix the migrate passed to addBacklink`
	}
}

/**
 * The store holds an event (`eventId`) of a tag (`tag`) this build's registry
 * does not declare, and a read needed to decode it: a backlink migration
 * followed a backlink to it. Deploy a build whose registry declares the tag.
 *
 * @since 0.1.0
 * @public
 */
export class StoredTagUndeclared extends Schema.TaggedError<StoredTagUndeclared>()(
	"StoredTagUndeclared",
	{
		eventId: Schema.String,
		tag: Schema.String,
	}
) {
	get message() {
		return `Stored event ${this.eventId} is a ${this.tag}, which this build's registry does not declare: deploy a build that declares it`
	}
}

/**
 * What a backlink migration fails with: its `migrate` failed or answered
 * something it may not, or the causal past it reads could not be read (a
 * stored payload or tag this build cannot decode, a required backlink absent,
 * a parent the store lacks, a storage failure). A read of an event that
 * predates an added backlink fails with these as well as its own.
 *
 * @since 0.1.0
 * @public
 */
export type BacklinkMigrationFailure =
	| BacklinkMigrationThrew
	| BacklinkMigrationAnswerRejected
	| StoredPayloadUndecodable
	| StoredTagUndeclared
	| BacklinkMissing
	| CausalParentMissing
	| StorageFailure

/**
 * The credential is bad: missing, malformed, expired or unknown, or a hub
 * that judges its callers was sent a chain with no caller. Act on it (sign in
 * again); waiting does not help. Deliberately without detail: an
 * unauthenticated caller is not told which.
 *
 * @since 0.1.0
 * @public
 */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {}) {}

/**
 * The identity provider could not be reached (its key set, its session
 * store): the credential was not judged. Wait and repeat; never answered as
 * {@link Unauthenticated} ("a key-fetch failure is a 5xx, never a 401").
 *
 * @since 0.1.0
 * @public
 */
export class AuthenticationUnavailable extends Schema.TaggedError<AuthenticationUnavailable>()(
	"AuthenticationUnavailable",
	{}
) {}

/**
 * What a read of decoded events fails with: a storage failure, or, for an
 * event stored before a backlink was added, its migration's failure
 * ({@link BacklinkMigrationFailure}).
 *
 * @since 0.1.0
 * @public
 */
export type ReadFailure = StorageFailure | BacklinkMigrationFailure

/**
 * The failures a store's operations give: a chain's checks (a missing parent or backlink, a wrong backlink tag, a
 * disagreeing path, a deprecated tag), an event not found, and a storage failure.
 *
 * @since 0.1.0
 * @public
 */
export type StoreError =
	| CausalParentMissing
	| BacklinkTagInvalid
	| BacklinkMissing
	| StorageFailure
	| EventNotFound
	| PathAgreementViolated
	| DeprecatedEventEmitted
