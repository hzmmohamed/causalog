/**
 * The error catalogue (`docs/architecture/operations.md` §3): every error
 * the library can return, keyed by its tag, with its layer, whether it is an
 * expected error or a defect, whether repeating the request can succeed,
 * whether the tag is stable API, and its wire mapping (HTTP status, MCP
 * result, sync verdict). The surfaces map refusals from this data.
 *
 * `scripts/error-catalogue.ts` writes `api/errors.md` from it and fails CI when
 * an exported error class has no entry here, or an entry names no exported
 * error. This module imports nothing, so plain Node can read it.
 *
 * Each entry's `link` is its row on the docs site's errors page
 * (`…/reference/errors#<tag lower-cased>`); an error's JSDoc and message
 * point there.
 *
 * Mapping defaults (§3): a requirement's refusal → 409; forbidden → 403; not
 * found → 404; a decode failure of the input → 400; a conflict → 409,
 * retryable; storage and transport failures → 503, retryable; defects → 500
 * with no detail.
 */

/**
 * Where in the library the error arises.
 *
 * @since 0.1.0
 * @public
 */
export type ErrorLayer =
	| "definition"
	| "append"
	| "read"
	| "command"
	| "query"
	| "sync"
	| "projection"
	| "surface"

/**
 * One error's row in the catalogue.
 *
 * @since 0.1.0
 * @public
 */
export interface ErrorCatalogueEntry {
	readonly layer: ErrorLayer
	/** An expected error is part of the API (typed, documented); a defect is a bug. */
	readonly kind: "expected" | "defect"
	/** Whether repeating the same request can succeed. */
	readonly retryable: boolean
	/** Stable API: renaming or removing a public tag is a breaking change. */
	readonly public: boolean
	/** Leases and projectors are outside the published entries (DR-15); sync is `@causalog/sync`. */
	readonly legacy: boolean
	readonly http: number
	/**
	 * `tool-error`: a tool result with `isError: true` carrying the tagged JSON;
	 * `internal-error`: a JSON-RPC internal error with no detail (defects).
	 */
	readonly mcp: "tool-error" | "internal-error"
	/** The sync verdict a chain gets when this error refuses it; `null` when sync never returns it. */
	readonly sync: "accepted" | "retry" | "refused" | null
	readonly meaning: string
	/**
	 * The row of every refusal: no class of its own, since each refusal is the
	 * class `refuse` makes for the name it is given.
	 */
	readonly refusals?: true
	/** The entry's row on the docs site's errors page. */
	readonly link: string
}

/** An entry as written here: its link comes from its tag. */
type EntryData = Omit<ErrorCatalogueEntry, "link">

/** Where the docs site publishes the catalogue (`api/errors.md`). */
const errorsPage = "https://hzmmohamed.github.io/causalog/reference/errors"

const expected = (
	layer: ErrorLayer,
	http: number,
	meaning: string,
	more: Partial<Pick<EntryData, "retryable" | "public" | "legacy" | "sync" | "refusals">> = {},
): EntryData => ({
	layer,
	kind: "expected",
	retryable: more.retryable ?? false,
	public: more.public ?? true,
	legacy: more.legacy ?? false,
	http,
	mcp: "tool-error",
	sync: more.sync ?? null,
	meaning,
	...(more.refusals === undefined ? {} : { refusals: more.refusals }),
})

const defect = (
	layer: ErrorLayer,
	meaning: string,
	more: Partial<Pick<EntryData, "retryable" | "public" | "legacy" | "sync" | "refusals">> = {},
): EntryData => ({
	layer,
	kind: "defect",
	retryable: more.retryable ?? false,
	public: more.public ?? true,
	legacy: more.legacy ?? false,
	http: 500,
	mcp: "internal-error",
	sync: more.sync ?? null,
	meaning,
	...(more.refusals === undefined ? {} : { refusals: more.refusals }),
})

const entries = {
	// definition
	StoreLayoutTooNew: defect("definition", "The store's recorded layout is newer than this build knows: a newer build migrated it."),
	DeployRefused: expected(
		"definition",
		409,
		"The deploy gate (`Deployment.gate`, and `@causalog/alchemy`'s `Causalog.Gate` over it) refused a deploy; `findings` holds each, tagged: a locked rule deleted, weakened or downgraded (`RuleLockBroken`), a domain-lint finding the baseline does not accept (`DomainLintUnaccepted`), a registry that cannot read what the deployed one wrote (`RegistryIncompatible`), or a recently seen device the registry would strand (`DevicesStranded`).",
	),
	LockUnreadable: defect(
		"definition",
		"`Deployment.check` could not read the rule lock file at `path`: it is absent or is not a lock file. The gate never passes on a lock it could not read; write it with `Deployment.Lock.render` (or `Verify.model`'s `lock`).",
	),
	BaselineUnreadable: defect(
		"definition",
		"`Deployment.check` could not read the domain baseline file at `path`. The gate never passes on a baseline it could not read; write it with `DomainLint.baselineOf`.",
	),
	StoreDifferedFromMemory: defect(
		"definition",
		"A store under the differential test (`@causalog/testing/store`) refused a history the memory store took, held other events than the memory store, or read an event before its parent.",
	),
	SelectionNotCarried: defect(
		"definition",
		"`ReplicationStream.make` refused a selection when its parameters were given: its filter has a part the sync wire cannot carry (a role path, `ids`, an `and` or an `occurredAt` window), so it would fetch more than it names.",
	),
	RegistryInvalid: defect(
		"definition",
		"`Registry.define` refused the definition, listing every problem, each naming its tag: a check its type makes, repeated when it runs (an actor key that names no backlink, a backlink to no tag, `\"content\"` without an actor), a backlink cycle, or a payload field and a backlink of one name.",
	),
	ModelInvalid: defect(
		"definition",
		"`Model.make` refused the model: a command emits, or a query selects, a tag not in its registry, a name is listed twice, a `horizonOnly` tag is undeclared, or a rule fails its static check.",
	),
	// @causalog/testing: what a law, a story or `Verify.model` reports (a test's failure, never a request's)
	StoreLawViolated: defect(
		"definition",
		"A store under the store laws (`@causalog/testing/internal`) broke one: which law, the arrival order, and what differed.",
	),
	Diverged: defect("definition", "The replica law (`@causalog/testing/internal`): after a schedule, healed and quiesced, the replicas differ."),
	UnderMergeContradicted: defect(
		"definition",
		"The replica law: a rule's classification under merge contradicts its `underMerge` or its commands' `offline` declarations.",
	),
	FoldOrderDependent: defect("definition", "The order law: a query fold's answer depends on the order events arrive in; the report names the swap."),
	RuleBroken: defect("definition", "The rule law: a rule broken, or a sometimes rule never reached; the report names the shortest history."),
	FilterUnpinned: defect("definition", "The rule law's lint: a command reads a rule's sources without pinning them, so no history was generated."),
	StoryDeviated: defect("definition", "A story (`@causalog/testing`) did not go as written: a step's outcome, or a rule broken at the end."),
	ModelUnverified: defect("definition", "`Verify.model` (`@causalog/testing`) found a line of its report that fails."),
	JsonLogicOperatorUnsupported: expected(
		"definition",
		400,
		"A payload predicate uses an operator outside the SQL compilers' set; `operator` names it (`json-logic-effect`; raised when the filter is built, compiled or matched).",
	),
	JsonLogicRuleMalformed: expected(
		"definition",
		400,
		"A payload predicate has a shape the SQL compilers do not take: an operand count, a side that must be a field, a needle or candidate that is not a literal, or a literal holding NUL or a non-finite number (`json-logic-effect`).",
	),
	JsonLogicFieldUndeclared: expected(
		"definition",
		400,
		"A payload predicate's `var` names a field its payload schema does not declare, or a path that cannot name one; `path` is the path (`json-logic-effect`; raised when the filter is compiled).",
	),
	StoreLayoutNotMigrated: expected(
		"definition",
		503,
		"A store that does not migrate (`layout: \"check\"`, or Postgres's serverless store) found its layout missing or older than its code's, and the deploy step had not migrated it in time.",
		{ retryable: true },
	),

	RewriteTransformInvalid: expected(
		"definition",
		400,
		"A history rewrite's transform threw on an event, asked for a derived salt or nonce when `Rewrite.plan` was given no `rewriteKey` (`docs/spec/event-id.md` §4.1), or gave an event a payload that does not encode with its tag's schema or has no canonical form.",
	),
	RewriteTargetNotEmpty: expected("definition", 409, "`Rewrite.apply` was given a store that already holds events; a rewrite is applied to an empty copy."),
	RewriteEventsMismatched: expected(
		"definition",
		409,
		"`Rewrite.verify`: the rewritten store misses an event of the plan, holds one the plan does not, or holds one whose content does not hash to its id.",
	),
	RewriteAnswerChanged: expected(
		"definition",
		409,
		"`Rewrite.verify`: a query's answer over the rewritten store differs from its answer over the original mapped through the id map (the query reads what the rewrite changed).",
	),
	// append
	CausalParentMissing: expected("append", 409, "A backlink names an event that is neither stored nor earlier in the same chain (rule 1); from `append` it names the event's `tag` and the `backlink` key.", {
		sync: "refused",
	}),
	BacklinkTagInvalid: expected("append", 400, "A backlink names an event of a tag the registry does not declare for that key; a hub refuses a submitted chain with it, naming the `chainId` and the `eventId`.", {
		sync: "refused",
	}),
	BacklinkMissing: expected("append", 400, "An event recorded at or after the revision from which a `from-now` backlink is required lacks it (`rev` ≥ `requiredFrom`): a malformed new event. From `append` a backstop to the type check; from a replicated insert, a verdict.", {
		sync: "refused",
	}),
	PathAgreementViolated: expected(
		"append",
		409,
		"An event breaks one of its tag's path agreements (`agree`): two backlink paths reach different events; `violations` names each. An append fails with it, and a hub refuses a submitted chain with it.",
		{ sync: "refused" },
	),
	DeprecatedEventEmitted: defect("append", "A chain emits an event tag the registry has deprecated (runtime backstop to the type check)."),
	EventDeletionRefused: expected("append", 409, "`deleteEvents` refused the call and deleted nothing; lists every refused id with its reason."),
	ContextChanged: expected(
		"append",
		409,
		"An append given `validatedAgainst` found an event its context's pinned reads match stored since the context was captured; `reads` names them, `expectedSequence` and `actualSequence` the context's sequence and the newest such event's (`causalog/store`; a command retries on it, and one that outlives its retries fails with `AppendConflicted`).",
		{ retryable: true },
	),
	StorageUnreachable: expected("append", 503, "The store could not reach its storage (a connection refused, lost or not to spare, a server shutting down or starting): retry later.", {
		retryable: true,
	}),
	StorageBusy: expected("append", 503, "The storage could not do the work now (a lost deadlock or serialization race, a lock that gave up waiting, `SQLITE_BUSY`): retry.", {
		retryable: true,
	}),
	StorageRejected: defect("append", "The storage refused a statement (a constraint, a missing table, a syntax error, a permission, `SQLITE_LOCKED`): a bug or a layout problem, answered with no detail."),
	StoredRowUndecodable: defect("read", "A row the store holds does not decode as a record of its layout (`row` names it): the storage was written by something else, or damaged."),
	ContentAddressMismatched: expected("append", 400, "An event's content does not hash to the id it claims.", { sync: "refused" }),
	PayloadNotCanonical: expected(
		"append",
		400,
		"A payload has no canonical form (U+0000, a lone surrogate, a non-finite number), or a replicated event breaks the canonical-form rules (`docs/spec/event-id.md` §3, §6).",
		{ sync: "refused" },
	),
	SegmentRefused: expected(
		"append",
		400,
		"`Import.run` (BK01): a segment's key names no position range or overlaps another's, its footer is missing or disagrees with its lines, a line is malformed, not canonical or does not hash to its id, a segment next to it is missing (the footers' chain is broken), or the replicated insert refused one of its events. Nothing is stored when the import's own checks refuse; a refusal by the store's insert leaves the batches before it stored, and a re-run goes on where it stopped.",
	),
	DestinationNotEmpty: expected(
		"append",
		409,
		"`Export.toDirectory` (BK01): the directory already holds files, so an older export's segments would sit beside the new ones: export into an empty or absent directory.",
	),

	// read
	EventNotFound: expected("read", 404, "No event with the requested id, or none the caller may read (answered alike: no existence oracle); a hub's `FetchEvent` answers it too."),
	EventTagMismatched: expected("read", 404, "The event with the requested id has a different tag than the caller expected."),
	PositionFromAnotherInstance: expected(
		"read",
		409,
		"A read or a context's append named a position another store instance issued (or one no store issued); positions compare only within the instance that issued them, and a restore from backup is another instance.",
	),
	PositionAhead: expected(
		"query",
		409,
		"A read-your-writes token (`Queries.run(…, { after })`) names a position past what the answer includes, refused at once rather than waited on. Two cases: past the store's head, a position this store never issued (a retry gives the same answer); or, for a query read from a declared projector's tables (`Projector.query`), past the projector's checkpoint, a position behind the head that the tables do not include yet (a retry once the projector catches up is answered).",
	),
	SocketClosed: expected(
		"read",
		503,
		"`Subscriptions.connect` (`@causalog/do`): the socket to a unit closed, because the connection dropped or the object closed it. Connect again with `from` the position of the last event delivered: a message on its way when it closed is not sent again.",
		{ retryable: true },
	),
	SocketMessageUnknown: expected(
		"read",
		400,
		"`Subscriptions.connect` (`@causalog/do`): the object sent a message this client cannot read, of another protocol version or not of its shape, or an event of a tag its registry does not declare.",
	),
	SocketRefused: expected(
		"read",
		403,
		"`Subscriptions.connect` (`@causalog/do`): the object refused the socket's upgrade. `status` is its answer's: the application's filter refused the caller (401, 403), or the filter is too large to keep with a socket (413, naming its size).",
	),
	QueryBoundExceeded: expected(
		"query",
		422,
		"`Queries.run` refused a query with a `bound` and no materialisation policy whose sources select more events than the bound up to the frontier (`queries.md` §6), whichever engine answers: a cold read that large is refused, not waited on. Give the query a policy (`Materialize`) or narrower sources.",
	),
	QueryUnserved: expected(
		"query",
		503,
		"`Queries.run` was given a query read from a declared projector's tables (`Projector.query` of `@causalog/projection-postgres`), and no warm layer in context keeps that projector: there is no table to answer from and no fold to answer otherwise. Provide `Warm.layer` with the model the query is in.",
	),
	ShadowReadDiffered: defect("query", "Under `Queries.shadow()` (a test layer), a run's engine (the reducers' SQL, a query's accelerator, a warm table or a fold cache) answered otherwise than the reference fold at the same frontier: the engine is wrong. The defect names the query, the engine and both answers."),
	PredicateThrew: defect("read", "A payload predicate threw while it was evaluated: a failure of the read, never \"no match\"."),
	StoredPayloadUndecodable: defect("read", "A stored payload no longer decodes with its tag's schema (an in-place edit where a revision was needed)."),
	StoreRegistryMismatched: defect("read", "`EventStore.for(registry)` was given a registry with an event the store's registry does not declare with the same definition (a wiring bug: the typed store's reads would not match its types)."),
	UnknownTagsHeld: expected(
		"read",
		409,
		"`Export.run` (BK01): the store holds events of tags its registry does not declare, which no read delivers, so the export would leave them out: export with a registry that declares them.",
	),
	BacklinkMigrationThrew: defect("read", "The `migrate` of a backlink added by `addBacklink` failed for a stored event that predates the key; the read fails with it."),
	BacklinkMigrationAnswerRejected: defect("read", "The `migrate` of a backlink added by `addBacklink` answered something the backlink cannot name: `reason` is `notAnId`, `outsideCausalPast` or `wrongTag`; the read fails with it."),
	StoredTagUndeclared: defect("read", "A read needed a stored event of a tag this build's registry does not declare (a backlink migration followed a backlink to it)."),

	// command
	CommandRefused: expected(
		"command",
		409,
		"A requirement of the command refused it. The error's tag is the name its requirement gave `refuse` (`BookAlreadyLoaned`), caught by that name; `requirement` names the requirement, `message` says why, `subjectId` is the entity it ran into, when it names one, and `others` lists every other requirement that refused, in declaration order. Nothing was appended.",
		{ refusals: true },
	),
	InputInvalid: expected(
		"command",
		400,
		"A command's input or a query's parameters did not decode with their schema (`Commands.run`, `Queries.run`, and every surface the same): `path` is the field, and the message names the command or query and what the field should be. Nothing was read or appended.",
	),
	UndeclaredEventEmitted: defect("command", "A handler's chain holds a tag its command does not declare in `emits`."),
	ActorBacklinkMismatched: defect(
		"command",
		"An actor backlink of a handler's chain is not the running actor's principal: the handler set it (the pipeline fills it), or the actor has no principal of its kind and the backlink is required (I05).",
	),
	DraftPayloadInvalid: expected("command", 400, "A chain node's payload failed to decode or encode with its event's schema; `node` names the node."),
	ChainRefUnresolved: expected("command", 400, "A chain's backlink did not resolve: `ref` names a node the chain does not define earlier, an input slot nothing satisfied, or a null backlink (`reason`)."),
	AppendConflicted: expected(
		"command",
		409,
		"A command's append found its reads changed (`ContextChanged`) on every attempt its retries allow: `command` names it, `attempts` is its retries plus one and `reads` the reads that were pinned. Nothing was appended; run the command again.",
		{ retryable: true },
	),
	PlanChanged: expected(
		"command",
		409,
		"`runPlan` / `Api.confirm` refused a plan (DR-80): run now, the command drafts other events than the plan approved (`reason: \"events\"`, e.g. another actor), or an event the plan's pinned reads match was stored after its position (`\"moved\"`: plan again). Nothing was appended.",
	),

	// surface
	ApiInvalid: defect(
		"definition",
		"`Api.make` refused what it was asked to expose, listing every problem: a command or query the model does not hold, one of the model's name that is another definition, or one exposed twice.",
	),
	Unauthenticated: expected("surface", 401, "The request's credential is missing, malformed, expired or unknown (I03; deliberately without detail): sign in again. A hub that judges its callers refuses a chain sent with no caller with it.", {
		sync: "refused",
	}),
	AuthenticationUnavailable: expected("surface", 503, "The identity provider could not be reached, so the credential was not judged (I03): repeat later.", {
		retryable: true,
	}),
	ProposalNotFound: expected(
		"surface",
		404,
		"`Api.confirm` found no proposal of that id: never made, used up (appended, or refused for good), being confirmed by another call, expired, or of a command the `Api` does not expose.",
	),
	OperationUnknown: expected("surface", 404, "`run_operation` (the tools of `Api.layerMcp` or `Api.toToolkit` in catalogue mode) was given a name the `Api` does not expose; `find_operations` lists the names."),
	// sync: @causalog/sync and the ports of causalog/internal (T44b)
	SyncAuthDenied: expected("sync", 401, "The sync RPC caller presented no valid token (deliberately without detail).", {
		sync: "refused",
	}),
	AuthorMismatched: expected(
		"sync",
		403,
		"Admission: a submitted event's actor backlink is not the authenticated caller's principal of its kind (I05; an authentication check, not authorization's `Forbidden`).",
		{ sync: "refused" },
	),
	AuthoringClassRefused: expected(
		"sync",
		403,
		"Admission: a submitted event's tag has authoring class `\"hub\"` (the default) in the hub's registry; only the hub writes it (I05, DR-E).",
		{ sync: "refused" },
	),
	ParentUnavailable: expected(
		"sync",
		409,
		"Admission: a submitted event's backlink names an event the hub does not hold, or one outside the author's read standing as of the device's last acknowledged sync; answered alike (no existence oracle; threat model row 19).",
		{ sync: "refused" },
	),
	ChainRefused: expected("sync", 400, "Admission: the hub's check or the application's (`Admission.refused`) refused an event of a submitted chain, or the parent it follows; `reason` says why.", {
		sync: "refused",
	}),
	ChainMalformed: expected(
		"sync",
		400,
		"A submitted chain's structure is broken: an event backlinks a later one (`backlinkBeforeDefinition`), the batch's chains depend on each other in a cycle (`dependencyCycle`), or a chain id appears twice in the batch (`duplicateId`).",
		{ sync: "refused" },
	),
	DependencyRefused: expected("sync", 409, "A submitted chain depends on another chain of the batch that the hub refused (`dependsOnChainId`).", {
		sync: "refused",
	}),
	DependencyPending: expected("sync", 409, "A submitted chain depends on another chain of the batch the hub has not processed yet: send it again.", {
		retryable: true,
		sync: "retry",
	}),
	DeprecatedEventSubmitted: expected(
		"sync",
		400,
		"A submitted chain holds an event of a tag the hub's registry deprecates, and the registry the hub recorded for the device knows the deprecation (evolution rule 4).",
		{ sync: "refused" },
	),
	BatchTooLarge: expected("sync", 413, "A submitted batch is over one of admission's budgets (`budget`: bytes, events a chain, depth inside a chain, events waiting on a missing parent), whose `limit` it `count`s past; nothing was persisted (split and resend).", {
		retryable: true,
		sync: "retry",
	}),
	ChainTooLarge: expected("sync", 413, "One chain is larger than any batch may be; the client parks it.", {
		sync: "refused",
	}),
	FetchFilterMissing: expected("sync", 400, "A `FetchByFilter` named no filter: the hub serves no page of everything."),
	HubUnreachable: expected("sync", 503, "No verdict: a call to the hub did not reach it, or its answer was lost or did not decode.", {
		retryable: true,
		sync: "retry",
	}),
	ProtocolTooOld: expected("sync", 426, "The device speaks a sync protocol version older than the hub answers; `minimum` is the oldest it does (update required).", {
		sync: "refused",
	}),
	ProtocolTooNew: expected("sync", 400, "The device speaks a sync protocol version newer than the hub knows; `maximum` is the newest it does (hubs deploy first).", {
		sync: "refused",
	}),
	QuarantinedEventNotFound: expected("sync", 404, "A hub command named an event the quarantine does not hold (never quarantined, or already accepted or rejected)."),
	ParentStillQuarantined: expected("sync", 409, "A quarantined event cannot be accepted while a parent of it is still quarantined; accept the parent first."),
	ReplicationDenied: expected("sync", 403, "The remote refused replication of a stream (a session to act on, never \"offline\")."),
	ReplicatedEventRejected: expected(
		"sync",
		502,
		"The store refused an event the remote served for a stream; `reason` is the store's tag (its content does not hash to its id, no canonical form, a parent not local, a backlink of the wrong tag, a required backlink missing). Stop the stream.",
	),
	ReplicationUnavailable: expected("sync", 503, "The remote could not be reached (\"offline\").", { retryable: true }),
	ReplicationUnsupported: expected("sync", 422, "The stream descriptor needs something the RPC surface does not offer."),

	// projection (the projection packages, T45b)
	ProjectorHandlerThrew: expected("projection", 500, "A projector's handlers failed on a run of events (the cause of a `ProjectorStepRolledBack`).", {
		retryable: true,
	}),
	ProjectorStepRolledBack: expected("projection", 500, "A projector step failed and rolled back (a handler, a SQL error, a read).", {
		retryable: true,
	}),
	ProjectorEventPoisoned: expected("projection", 500, "Bisection isolated one event whose handler or writes fail on their own."),
	ProjectorLeaseLost: expected("projection", 503, "Another instance claimed the projector's lease; go back to standby.", {
		retryable: true,
	}),
	UnitIncomplete: expected("projection", 503, "A drain's run ended before a projection unit reached the store's head (a step failed, or the budget ran out); run it again.", {
		retryable: true,
	}),
	DdlUnparsable: defect("projection", "A projector declaration's DDL statement does not parse or is not a CREATE."),
	DeclarationDrifted: defect("projection", "The database schema differs from the projector's declaration."),
	DeclarationUnreadable: defect("projection", "A projector declaration has statements that cannot be read."),
	ProjectorRowRefused: defect("projection", "A projector emitted a row its declaration does not allow (undeclared table or column, bad value)."),
	LookupTableUndeclared: defect("projection", "A handler looked a row up in a table the projector does not declare, or one with no usable primary key."),
	UnitNotInteractive: defect("projection", "A unit given to the read-freshness layer is not INTERACTIVE: the drain owns it."),
} as const satisfies Record<string, EntryData>

/**
 * Every error the library can return, keyed by its tag (the class name), each with its link.
 *
 * @since 0.1.0
 * @public
 */
export const ErrorCatalogue: { readonly [Tag in keyof typeof entries]: (typeof entries)[Tag] & { readonly link: string } } =
	Object.fromEntries(
		Object.entries(entries).map(([tag, entry]) => [tag, { ...entry, link: `${errorsPage}#${tag.toLowerCase()}` }]),
	) as never
