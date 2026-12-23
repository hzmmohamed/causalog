# API decisions: the five naming questions (RG-1, X-4, CM-3, AP-1, CM-5)

**Status:** approved by the owner on 2026-12-23 (#487): all five, with the recommended answers (X-4 as redrafted,
option A), and the one-time exception to DR-21 · **Base:** `main` at
`d1ec91a2` (2026-12-23, after #485) · **Issues:** #359 RG-1, #360 X-4, #361 CM-3, #362 AP-1, #363 CM-5 · **Source:**
the [public-API critique](../../evaluation/2026-12-15-public-api-critique.md) §4 and §5 and its module files ·
**Carried out by:** API clean-up groups G3 #366, G4 #367 and G6 #369 (G8 #371 is touched, not changed)

The critique names these five as the decisions the owner must take before groups 3 and 4 (§5, "Decisions the owner
would need"). Each is a choice between two consistent options. All five were open, with no comments, when this was
drafted on 2026-12-23. Each answer lands in `docs/decisions/README.md` as a DR- entry, in the PR that starts its group, as the
issues say. Nothing has been posted on the issues and nothing labelled.

**Why now.** `RELEASING.md`: "Before 0.1 there are no compatibility shims." After 0.1, every rename here costs a
deprecation for one minor. Before it, a rename costs only its call sites, and nothing is published or deployed, so no
wire or protocol peer outside this repository sees a changed tag.

**How the counts were made.** `rg` over `packages/`, `examples/` and `docs-site/`, without `dist/`, the generated
`docs-site/reference/`, `packages/*/docs/history/` and changelogs. Counts are lines that match. "User-facing" means
`examples/`, `docs-site/`, `packages/causalog/AGENTS.md` and the package READMEs. The template (`create-causalog`)
copies `examples/getting-started` at build time, so its count is getting-started's. Nothing was installed or built,
because the link was metered. Breakage is therefore judged by reading the call sites, not by a type check.

## Summary

| # | Issue | Question | Recommended | Group | Scope change |
|---|---|---|---|---|---|
| 1 | #359 RG-1 | `backlinks` or `parents` on the read side | **`backlinks`** on the decoded event and in selectors. `parents` stays on the encoded node and the wire, and "parent" stays the word for the event at the other end | G4 | small: Story's `parents` (#485) joins |
| 2 | #360 X-4 | how an error is named (redrafted) | **Named like an event**: the subject, then what happened (`EventNotFound`, `StorageUnreachable`), with no suffix and no `…Failed`. The 19 `…Error` tags are split where the code tells their conditions apart | G3 | grows: the storage classifier, typed KV failures, protocol 10 |
| 3 | #361 CM-3 | decoded or encoded input for `Commands.run` | **Decoded** (`Schema.Type`), still checked at run time. No public `runEncoded` | G3 | grows: `plan`, `runPlan`, `CommandAtom`, Story's `InputOf`, `AGENTS.md` rule 6 |
| 4 | #362 AP-1 | the surfaces in one namespace | **One `Api` namespace**: `layerHttp`, `layerRpc`, `layerMcp`, `layer`, one `toWebHandler`. `Http` and `Ai` go | G4 | grows: `Ai`'s proposal flow (newer than the critique) needs a home |
| 5 | #363 CM-5 | does the requirement builder survive | **No**: remove it. `Requirement.make` takes `over` only | G6 | none. It may land before G3 |

## Owner's answers (2026-12-23)

The owner answered on #487. Each answer below is the owner's, and each lands in `docs/decisions/README.md` as a DR-
entry in the PR that starts its group.

- **RG-1 (#359): approved as recommended.** `backlinks` on the decoded event and in selectors, and `parents` on the
  encoded node and the wire. G4.
- **CM-3 (#361): approved as recommended (A).** Decoded input for `Commands.run`, `plan` and `runPlan`, and for
  `CommandAtom` and Story's `InputOf`. The owner asked where decoding happens; §3 now says ("Where decoding
  happens"). G3.
- **AP-1 (#362): approved as recommended.** One `Api` namespace. G4.
- **CM-5 (#363): approved as recommended.** Remove the requirement builder, as G6's first PR, ahead of G3.
- **X-4 (#360): approved as redrafted, option A.** The first draft (strip the suffix, keep `…Failed`) was not
  approved, and was replaced by the proposal in §2. The owner took that proposal's option A: errors named like events
  everywhere (rules 1–5), with the 19 `…Error` tags renamed, split, merged or dissolved as §2 tables them. G3.
- **DR-21 exception: approved.** Protocol 10 only, with no shim for version 9, before the first publish. It is recorded
  as a dated amendment to DR-21 in `docs/decisions/README.md`, in this PR.

## 1. RG-1 (#359): `backlinks` or `parents` on the read side

**What is decided.** One word for the named edge when an event is read. Today an author declares the edge as
`backlinks: { book: "BookAdded" }` and writes it the same way (`chain.add(…, { backlinks: { book } })`). A reader then
gets `event.parents.book`, and a fold selects `"parents.member"`. `packages/causalog/AGENTS.md` rule 3 has to warn
about this: "declared and written as `backlinks`, and read on a stored event as `parents`". The guide shows both
words on one line (`docs-site/guide/events.md:159`: `returned.backlinks.loan.pipe(… loan.parents.book)`). An agent
that writes `event.backlinks.book` gets TS2339, with the registry's whole type in the message (`01-registry.md`
finding 2).

**Why before 0.1.** `event.parents` is in the guide's first query (`examples/getting-started/src/queries.ts:9`), so
every application has it in its folds.

**On main today.**
- The decoded event is `StoredEventSingle.parents` (`packages/causalog/src/Event.ts:67`). The encoded node is
  `EncodedEventNode.parents` (`EventStore.ts:159`), for re-hashing and sync. The word is not in the id's preimage
  (`docs/spec/event-id.md` does not name it), so neither option changes an id.
- `.parents`: 212 lines in 91 files. This mixes decoded reads, the encoded node, the store's internals and Story's
  own `parents` field. 28 lines are user-facing (selectors included), in 16 files: getting-started has 4 (and so
  the template), company 19, docs-site 4, `AGENTS.md` 1.
- The `"parents.` selector: 29 lines in 13 files. 16 are in the core's `src` (Fold, Reducer, ReducerSql, Pattern,
  projector/Warm). User-facing: `guide/query-language.md` 2, company 1, `AGENTS.md` 1.
- The `backlinks:` declaration and write: 1,395 lines in 256 files. The vocabulary is built on the word: `addBacklink`,
  `actorBacklinks`, "terminal tag" ("a tag nothing backlinks"), `clusterBy`, `BacklinkTagMismatchError`,
  `BacklinkMigration`.
- New since the critique: Story (#485) describes a played event with `parents: Record<role, id | id[]>`
  (`packages/testing/src/Story.ts:295`).

**Options.**

| | Option | Call sites it touches | Breaks | Docs and template |
|---|---|---|---|---|
| A | **`backlinks` on the read side.** `event.backlinks.book` and selector `"backlinks.member"`. Story's description field follows. `EncodedEventNode.parents`, the wire and the columns keep `parents` | the decoded reads among the 212 `.parents` lines (all 28 user-facing ones), the 29 selector lines, Story's field | the decoded property and the selector prefix (types and strings) | 4 lines in the template, 4 on the site, `AGENTS.md` rule 3 shrinks to "a backlink is `backlinks` everywhere" |
| B | **`parents` everywhere.** Declare and write `parents: { book }`, rename `addBacklink` and the rest | the 1,395 `backlinks:` lines, every `Backlink…` name, the vocabulary | every model's declaration, plus the registry's API | every guide page that defines an event, the vocabulary decision (DR-C) |
| C | **No change.** Keep both words, documented | none | none | `AGENTS.md` keeps its warning, and the trap stays |

**Recommended: A.** The edge is a *backlink*: the author named it, declared it and wrote it as one. The event at the
other end is a *parent*, which DR-A ("missing parent refused"), `MissingParentError` and the vocabulary's "direct
parent" already say. `event.backlinks.book` is then read as "the book backlink's target", and the word `parent`
keeps its one meaning. A costs about a tenth of B, and B would rewrite the vocabulary the rest of the API stands on.
The encoded node keeps `parents`: it is for store authors (`causalog/store`), it is on the wire, and renaming it
buys nothing a model author sees.

**Group: G4 #367.** It is listed there already (RG-1, with QR-5, "selectors accept `"backlinks.case"`"). **Scope:**
it grows a little. Story's `parents` field (#485, newer than G4) and the company's live views, which copy it
(`examples/company/src/live/*.ts`), come along. G4's PR should add a guard test: no `"parents.` selector in
`docs-site/` or `examples/`.

## 2. X-4 (#360): how an error is named (revised and approved, option A, 2026-12-23)

The first draft (strip the suffix, keep `…Failed`) was **not approved**. The owner's points:
- Dropping `Error` leaves bare nouns (`PersistedStorage`, `JsonLogic`) that cannot be error names.
- `…Failed` everywhere is just another suffix.
- Errors should be more specific where they can be.
- An error could be named the way an event is named.

This section is the proposal that follows from those points.

**What is decided.** One naming rule for every error class and wire tag. The G3 design note, and the renames in
ST-3, CM-1, CM-2, SY-2 and AP-3, start from it.

**Why before 0.1.** Tags are API and wire. `api/errors.md` says it: "renaming or removing a public tag is a breaking
change". Every tag travels as `_tag` over HTTP, RPC, MCP and sync.

### The rule

**An error is named like an event: the thing it is about, then what happened to it.** The library's events already
read this way (`BookAdded`, `MemberRegistered`, `PackageAssigned`), and so does a refusal in the guide
(`BookAlreadyLoaned`). An error is a fact about a run.

1. **Subject first, then the predicate, and the name ends in the predicate.** The subject is a noun in the
   vocabulary (`Event`, `Backlink`, `Chain`, `Batch`, `Storage`, `StoreLayout`, `Input`, `Position`, `Hub`, `Model`).
   It may carry its own adjective (`UndeclaredEvent…`, `UnknownTags…`). The predicate is either:
   - a past participle: `Refused`, `Rejected`, `Exhausted`, `Changed`, `Broken`, `Violated`, `Mismatched`,
     `Emitted`, `Exceeded`, `Denied`, `Threw`;
   - or a state: `NotFound`, `TooLarge`, `TooNew`, `Unreachable`, `Unavailable`, `Undecodable`, `Unreadable`,
     `Invalid`, `Missing`, `NotEmpty`, `NotCanonical`, `Unsupported`.

   So `InputInvalid`, not `InvalidInput`; `CausalParentMissing`, not `MissingCausalParent`. Sorted, the catalogue
   then groups by subject (`Backlink…`, `Chain…`, `Storage…`).
2. **No suffix and no noun of outcome.** Not `…Error`, `…Exception`, `…Failure`, and not `…Failed`, which says
   nothing the tag does not. Not a noun that names the outcome (`…Mismatch`, `…Violation`, `…Contradiction`,
   `…Dependence`): use its participle (`…Mismatched`, `…Violated`). The name must say *what* failed about the
   subject.
3. **One tag per condition the caller would act on differently.** Split a tag when its raise sites report
   conditions with different recovery: retry or not, the caller's bug or the operator's, which tag to read again.
   Keep one tag with a field when the conditions differ only in a quantity and share the recovery (`BatchTooLarge`'s
   `budget`). Merge two tags that name one condition (SY-2). Reuse an existing specific tag before adding one.
4. **Unions of errors are not errors.** A type that unions several tags is named for what it groups, plural or
   with `…Failure`, as `CommandFailure` already is: `StorageFailure`, `Api.ConfirmFailure`. Rule 2 is about tags.
5. **Authors' refusals follow the same rule.** The guide and the template already do. The rule is advice for
   authors, since a refusal's name is theirs to choose.

Rule 2 is checkable: a test over `api/errors.md` refuses a tag ending in `Error`, `Exception`, `Failure`,
`Failed`, `Mismatch`, `Violation`, `Contradiction` or `Dependence`. Rule 1 (a name that is an adjective and a noun,
with no predicate, such as `InvalidInput`) is checked when the catalogue's diff is reviewed. A word list could not
tell `UnknownOperation` from `UnknownTagsHeld`.

### The 58 tags without `Error`, checked

Of the 58, 53 do not end in `Failed`. Of those 53, **37 fit as they are**, 1 fits but should be renamed, and 15 do
not fit.

**Fit as they are (37):** `BaselineUnreadable`, `LockUnreadable`, `ModelInvalid`, `RewriteTargetNotEmpty`,
`RewriteTransformInvalid`, `RuleBroken`, `SelectionNotCarried`, `StoreLayoutTooNew`, `BacklinkMissing`,
`DeprecatedEventEmitted`, `DestinationNotEmpty`, `EventDeletionRefused`, `PathAgreementViolated`,
`PayloadNotCanonical`, `SegmentRefused`, `PositionFromAnotherInstance`, `StoredPayloadUndecodable`,
`UnknownTagsHeld`, `PlanChanged`, `UndeclaredEventEmitted`, `PositionAhead`, `QueryBoundExceeded`,
`AuthoringClassRefused`, `HubUnreachable`, `ParentStillQuarantined`, `ParentUnavailable`, `ProtocolTooNew`,
`ProtocolTooOld`, `QuarantinedEventNotFound`, `ReplicationDenied`, `ReplicationUnavailable`,
`ReplicationUnsupported`, `SyncAuthDenied`, `AuthenticationUnavailable`, `ProposalNotFound`, `Unauthenticated`
and `Diverged`.

Two of these are worth a note:
- `Unauthenticated` and `Diverged` are a state with no subject. They read well on their own, so they stay. A
  subject could be added to `Diverged` (`ReplicasDiverged`), as an option the note may take.
- `ModelInvalid` fits. It is a verdict that holds tagged `problems`, and it pairs with `ModelUnverified` below.

**Fits, but renamed for its subject (1):** `ConflictRetryExhausted`. Its subject, "conflict retry", is not a thing
in the domain. What happened is that the command's append conflicted, more often than its retries allow. So it
becomes **`AppendConflicted { attempts }`**. CM-2's `Conflict` would be a bare noun under rule 2. 25 lines in 8
files, 1 user-facing.

**Do not fit (15): 305 lines in 65 files, 12 user-facing, none in the template.**

| Today | Why it does not fit | Under the rule | Lines (user-facing) |
|---|---|---|---|
| `InvalidInput` | adjective first | `InputInvalid` | 58 (2) |
| `MissingCausalParent` | adjective first | `CausalParentMissing` | 57 (2) |
| `InvalidBacklinkTag` | adjective first | `BacklinkTagInvalid` (also takes sync's `BacklinkTagMismatchError`, the same condition) | 36 (0) |
| `UnknownOperation` | adjective first | `OperationUnknown` | 10 (1) |
| `UnpinnedFilter` | adjective first | `FilterUnpinned` | 9 (0) |
| `ContentAddressMismatch` | noun of outcome | `ContentAddressMismatched` | 19 (0) |
| `StoreRegistryMismatch` | noun of outcome | `StoreRegistryMismatched` | 11 (0) |
| `ActorBacklinkMismatch` | noun of outcome | `ActorBacklinkMismatched` | 14 (2) |
| `AuthorMismatch` | noun of outcome | `AuthorMismatched` | 21 (5) |
| `RewriteEventMismatch` | noun of outcome | `RewriteEventsMismatched` | 10 (1) |
| `DifferentialMismatch` | noun of outcome, subject unclear | `StoreDifferedFromMemory` | 6 (0) |
| `StoreLawViolation` | noun of outcome | `StoreLawViolated` | 31 (0) |
| `MergeContradiction` | noun of outcome | `UnderMergeContradicted` | 7 (0) |
| `OrderDependence` | noun of outcome | `FoldOrderDependent` | 8 (0) |
| `RewriteQueryDiffers` | a present-tense verb | `RewriteAnswerChanged` | 11 (1) |

### The five `…Failed` tags

Each is a verdict that holds findings, except `PathAgreementFailed`. Under rule 2 each says what happened instead.

| Today | Fields | Under the rule | Lines (user-facing, template) |
|---|---|---|---|
| `GateFailed` | `model`, `findings` (each tagged) | **`DeployRefused { findings }`**: the catalogue already says "refused a deploy" | 30 (9, 3) |
| `VerifyFailed` | `model`, `report` | **`ModelUnverified { report }`**: the report holds lint, lock and law lines, not only counterexamples, so `VerificationFoundCounterexamples` would be too narrow. It pairs with `ModelInvalid` | 24 (1, 0) |
| `StoryFailed` | `story`, `step` (or none), `reason`, `broken` | **`StoryDeviated`**: "did not go as written". `step` already says whether a step deviated or a rule broke at the end. A test does not catch it, so splitting it buys nothing | 12 (1, 0) |
| `RequirementFailed` | `requirementName`, `errorTypeName`, `violations` | **goes with CM-1**: the command fails with the refusal's own name (`BookAlreadyLoaned`). If a wrapper survives CM-1, it is `CommandRefused` | 86 (10, 2), counted with CM-1 |
| `PathAgreementFailed` | `chainId`, `eventId`, paths | **merged into `PathAgreementViolated`**: one condition (SY-2). It becomes an `expected` tag that is also a sync verdict, as `BacklinkMissing` is | 23 (0, 0) |

The gate's finding tags follow the rule too. `RuleLockBroken` and `RegistryIncompatible` fit. `DomainLintFinding`
becomes `DomainLintUnaccepted`, and `RegistrySkew` becomes `DevicesStranded`.

### The 19 `…Error` tags: what raises them, and what each becomes

Raise sites are in shipped `packages/*/src`, tests excluded. Where a helper builds the error, each call of the helper
is one site. "Wire" means the tag is in the sync protocol's `ChainErrorSchema` or an RPC error union, or on the
`@causalog/api` surfaces.

**`PersistedStorageError` (130 raise sites: 77 direct, 53 through helpers; 512 lines). Split.** It has only
`message?` and `cause?`, so its conditions are told apart by the raise site or by walking `cause`:

| What the sites report | Sites | Becomes |
|---|---|---|
| a SQL or driver call failed | 89 (Postgres 24 direct, SQLite 26 direct, 37 through `storageError` and its kin, 2 KV `backing` helpers wrapping 39 calls) | classified by cause, in one place: **`StorageUnreachable`** (connection lost or refused: `SqlError.reason` `ConnectionError`, SQLSTATE 08xxx, 57P01–03, 53300, `ECONNRESET`…; retryable), **`StorageBusy`** (deadlock, serialization, lock timeout, `SQLITE_BUSY`; retryable), **`StorageRejected`** (any other statement the store refused: constraint, syntax, permission; not retryable, a bug or a layout problem). `causalog/src/TransientError.ts` already makes exactly this split through `cause` for the projector's retries, so the classifier exists |
| a stored row could not be decoded | 7 (`postgres/src/Subscribe.ts:233`, `sqlite/src/Subscribe.ts:85`, KV `Store.ts:266/869/1109`, KV `Migrations.ts:163`, `EventStoreMemory.ts:535`) | **`StoredRowUndecodable`**, beside the existing `StoredPayloadUndecodable` |
| a backlink migration failed, with `BacklinkMigrationError` as its `cause` | 2 (`BacklinkMigration.ts:494`, `:519`) | the migration's own tags (below), surfaced directly instead of as a `cause` |
| a payload predicate threw | 6 (`EventStoreMemory.ts:381/391/738`, KV `Store.ts:397/545/1008`) | **`PredicateThrew`** (below), surfaced directly |
| a caller's mistake | 2 (`sync/src/hub/SyncServer.ts:1633` "Invalid cursor", `:1641` "requires at least one filter") | **`PositionFromAnotherInstance`** (it exists: "or one no store issued") and **`FetchFilterMissing`** |
| not found | 1 (`SyncServer.ts:816`, "no event ${id}") | **`EventNotFound`** |
| the hub could not be reached | 1 (`causalog/src/Replication.ts:229`, any `hub.fetchEvent` failure) | **`HubUnreachable`** (it exists), or the hub's own tag passed through |
| the wire mapping | 5 (`api/src/Rpc.ts:338/366/401/430/453`) and 1 (`alchemy/src/Cloudflare.ts:274`) | the split tags travel as they are. `StorageUnreachable` and `StorageBusy` answer 503 and are retryable. `StorageRejected` is sent as a defect (500, no detail), so no SQL text leaks |
| memory-store wrappers that cannot fail, there for the type | 10 (`EventStoreMemory.ts`) | deleted. The memory store's error channel narrows |
| catch-all re-wraps | 7 (`postgres` and `sqlite` `CaptureContext`, `SyncServer.ts:627/1678/1691/1704/1768`) | each passes its cause's tag through. `PositionFromAnotherInstance` stays itself, and a defect stays a defect (`:1768` is a `catchCause`) |

For code that wants "any storage failure", `StorageFailure = StorageUnreachable | StorageBusy | StorageRejected`
is a type (rule 4), caught with `Effect.catchTags`. Three places cannot classify today, and G3 fixes them:
- KV backings throw raw, so the `Kv.Backing` port gets a typed failure.
- `sqlite/src/SyncColumns.ts:371/393/606` keep only `String(e)`.
- `sqlite/src/CaptureContext.ts:97` raises the error with neither message nor cause.

**The other 18:**

| Today | Sites | Conditions in the code | Becomes | Wire |
|---|---|---|---|---|
| `EventStoreSchemaPendingError` | 3 | one: the layout is missing or older, and no owner migrated it in time | **`StoreLayoutNotMigrated`** (beside `StoreLayoutTooNew`) | no |
| `EventNotFoundError` | 5 | one | **`EventNotFound`** | no |
| `EventNotFoundInRemoteError` | 4 | not held, or not readable by the caller, answered alike on purpose (no existence oracle) | **merged into `EventNotFound`**, kept indistinguishable | yes |
| `EventTagMismatchError` | 3 | one | **`EventTagMismatched`** | no |
| `PredicateEvaluationError` | 1 (+6 wrapped above) | one. It is a plain `Error` with no `_tag` | **`PredicateThrew`** (a defect, `Schema.TaggedError`) | no |
| `BacklinkMigrationError` | 8 calls of one helper, told apart only by `detail` | the author's `migrate` failed (`:370`); `migrate` answered a non-id, an id outside the causal past, or an event of the wrong tag (`:395/398/408`); the stored payload does not decode (`:313`); a required backlink is absent (`:338`); the stored tag is unknown (`:305`); loading failed (`:444`) | **split**: **`BacklinkMigrationThrew`** (1), **`BacklinkMigrationAnswerRejected { reason }`** (3, `reason`: `"notAnId" \| "outsideCausalPast" \| "wrongTag"`, one recovery: fix `migrate`), and the existing **`StoredPayloadUndecodable`** (1) and **`BacklinkMissing`** (1), plus **`StoredTagUndeclared`** (1) and the storage split (1). Surfaced directly, not as a `cause` | no |
| `ChainExecutionError` | 6 | payload decode (1) or schema encode (1) failed; canonical form refused (1); a ref to an undefined node, an unsatisfied input slot, or a backlink resolved to null (3) | **split**: **`DraftPayloadInvalid`** (2), the existing **`PayloadNotCanonical`** (1), **`ChainRefUnresolved { ref, reason }`** (3, all the author's chain bug) | api only |
| `JsonLogicError` | about 40 | unsupported operator (~4); bad shape: operand count, side, not a var, needle type (~25); bad or undeclared field path (~5); a literal with NUL or a non-finite number (2); catch-alls (2); internal (1) | **split**: **`JsonLogicOperatorUnsupported`**, **`JsonLogicRuleMalformed`** (shape and literals), **`JsonLogicFieldUndeclared`**, and the internal one a defect. The prefix stays because the package stands alone (DR-12) | no |
| `AuthorizationError` | 2 | no authenticated actor (`SyncServer.ts:1352`); a deprecated tag the device's recorded registry knows (`:604`, flagged by `metadata.refusal`) | **split**: **`Unauthenticated`** (it exists; AU-4 gives it one home) and **`DeprecatedEventSubmitted`** (beside `DeprecatedEventEmitted`) | yes |
| `BacklinkTagMismatchError` | 1 | one, the store's `InvalidBacklinkTag` condition | **merged into `BacklinkTagInvalid`** | yes |
| `BatchTooLargeError` | 2 | over one of 4 budgets, named by `budget` | **`BatchTooLarge { budget }`**: one recovery (split and resend), so not split (rule 3) | yes |
| `ChainTooLargeError` | 1 | one | **`ChainTooLarge`** | no (device-local) |
| `ChainValidationError` | 6 | the hub's check refused the chain or its parent (`:490`); canonical form breached (`:682`); content address mismatched (`:705`); a backlink before its definition (`:1186`); a dependency cycle in the batch (`:1411`); a duplicate chain id (`:1519`) | **split**: **`ChainRefused`** (1), the existing **`PayloadNotCanonical`** (1) and **`ContentAddressMismatched`** (1), and **`ChainMalformed { reason }`** (3: `"backlinkBeforeDefinition" \| "dependencyCycle" \| "duplicateId"`, all the device's bug) | yes |
| `MissingParentError` | 1 | only `beforeAdmission`'s downgrade for a device below protocol 7, which the hub's `MINIMUM_PROTOCOL_VERSION` of 8 refuses first (`checkProtocolVersion`), so it is unreachable | **deleted**, with the downgrade (`SyncRpcServer.ts:114`) | yes (old) |
| `PendingDependencyError` | 2 | the chain it depends on was refused (`retryAfterMs: 0`, final); or it is not processed yet (`retryAfterMs: 1000`, retry) | **split**: **`DependencyRefused`** (final) and **`DependencyPending`** (retry): different recovery | yes |
| `SyncPersistenceError` | 12 | storage failed (6, retryable); the store refused the append as `MissingCausalParent` (1, retryable) or `BacklinkMissing`, `PayloadNotCanonical` or `ContentAddressMismatch` (3, final); the dead v6 downgrade (1); the client's own "not sent" (`SyncHub.ts:134`) | **dissolved** into what it wraps: the storage split (6), **`CausalParentMissing`**, **`BacklinkMissing`**, **`PayloadNotCanonical`**, **`ContentAddressMismatched`** (4), deleted (1), **`HubUnreachable`** (1). The chain result already carries `chainId` | yes |
| `ReplicationIntegrityError` | 5 | one each for the store's `ContentAddressMismatch`, `PayloadNotCanonical`, `MissingCausalParent`, `InvalidBacklinkTag`, `BacklinkMissing` | **`ReplicatedEventRejected { streamKey, eventId, reason }`**, with `reason` the store's tag. One recovery: the remote is wrong, so stop the stream | no |
| `ReplicationStorageError` | 1 | one, mapping `PersistedStorageError` | **dissolved**: the storage split passes through | no |

### The cost

| | Option A: the whole rule | Option B: no word-order clause |
|---|---|---|
| The 19 `…Error` tags | 7 renamed, 7 split, 2 dissolved, 2 merged, 1 deleted. 978 lines in 157 files, 3 user-facing, none in the template. 130 storage raise sites move through one classifier | the same |
| The 5 `…Failed` tags | 4 renamed or merged (`RequirementFailed` is CM-1's): 89 lines in 25 files, 11 user-facing, 3 in the template (`GateFailed` in getting-started's `migrate.ts` and `deploying.test.ts`) | the same |
| `ConflictRetryExhausted` | → `AppendConflicted`: 25 lines in 8 files, 1 user-facing | the same |
| The 15 that do not fit | 305 lines in 65 files, 12 user-facing, none in the template | only the 10 nouns of outcome: 136 lines in 40 files, 8 user-facing. `InvalidInput`, `MissingCausalParent`, `InvalidBacklinkTag`, `UnknownOperation` and `UnpinnedFilter` keep their order |
| Public tags | 77 become 82: 25 new, and 20 gone (the 19, plus `PathAgreementFailed`). Five fold into tags that already name their condition (`BacklinkTagMismatchError`, `EventNotFoundInRemoteError`, `PathAgreementFailed`, `SyncPersistenceError`, `ReplicationStorageError`) | the same |
| Total | about 1,400 lines; 27 user-facing, 3 in the template | about 1,230 lines; 23 user-facing, 3 in the template |

**Wire.**
- Tags that change on the sync protocol: `ChainValidationError`, `PendingDependencyError`, `SyncPersistenceError`,
  `AuthorizationError`, `BatchTooLargeError`, `EventNotFoundInRemoteError`, `BacklinkTagMismatchError`,
  `PathAgreementFailed`, `MissingCausalParent`, `AuthorMismatch` and `ContentAddressMismatch`, plus the storage
  tags inside `HUB_ERRORS`.
- Tags that change on the `@causalog/api` surfaces: `InvalidInput`, `ConflictRetryExhausted`, `ChainExecutionError`,
  `PersistedStorageError`, `UnknownOperation` and `RequirementFailed` (CM-1).
- DR-21 says the hub supports the current and the previous protocol version. Renamed tags are a protocol change, so
  keeping DR-21 to the letter would need a downgrade map for version 9: a shim, which `RELEASING.md` rules out
  before 0.1. No device outside this repository speaks any version. **Recommended:** protocol 10 with the new tags,
  and `MINIMUM_PROTOCOL_VERSION` raised to 10, once, recorded in the DR as an exception to DR-21 before 0.1. The
  version-6 downgrade code goes with it.

### Options

- **A. The rule as written, everywhere (Recommended).** Every public tag, the `…Failed` five and the gate's finding
  tags follow rules 1–5. The 19 are split, merged or dissolved as tabled. Protocol 10, with no previous-version
  shim.
- **B. The rule without its word-order clause.** As A, but a name may be an adjective and a noun with no predicate
  (`InvalidInput` and `MissingCausalParent` stay). It saves about 170 lines, 4 of them user-facing. The cost is a rule with an
  exception, and a catalogue that does not group by subject.
- **C. Names only, no splits.** Rename the 19 under the rule one for one (`PersistedStorageError` →
  `StorageFailed`?), and do not split. This is cheapest. It is not offered as a recommendation: the owner asked for
  specific errors, and it leaves the 130-site storage error, the 12-site `SyncPersistenceError` and the 6-site
  `ChainValidationError` as catch-alls.

**Recommended: A.** It answers each of the owner's points:
- No name is a bare noun.
- No suffix comes back in another form.
- Every split is one the code already makes at distinct raise sites, or through a field it already reads
  (`TransientError`'s classification, `metadata.refusal`, `retryAfterMs`). Rule 3 stops splits that change nothing
  for the caller (`BatchTooLarge`, `StoryDeviated`).
- Names read like the events beside them.

The word-order clause costs only about 170 lines, and the guide's own refusals already follow it.

**The alternative, if the owner wants fewer user-facing changes: B.** It keeps `InvalidInput` and
`MissingCausalParent`, the two most familiar names, and the rest of A.

**Group: G3 #366.** **Scope:** it grows. G3 now also carries:
- the storage classifier, moved from `TransientError` to where the stores raise;
- typed `Kv.Backing` failures;
- the SQLite sites that drop their cause;
- protocol 10;
- deleting the version-6 downgrade.

The G3 note lists the final names and the merged catalogue rows. The names above are the proposal it starts from.

## 3. CM-3 (#361): decoded or encoded input for `Commands.run`

**What is decided.** Whether a command's input is typed by its schema's decoded type, so an id of the wrong tag does
not compile, or by the encoded type as today, where every id is a plain `string`.

**Why before 0.1.** It is the type of the call every application makes. `Queries.run` takes the decoded type
already, so today the two sibling calls follow opposite rules (`02-commands-requirements-chains.md` finding 3).

**On main today.**
- `Commands.run`, `Commands.plan` and `Commands.runPlan` take `Schema.Codec.Encoded<D["inputSchema"]>`
  (`packages/causalog/src/Commands.ts:82`, `:101`, `:121`). So do `CommandAtom` (`packages/atom/src/CommandAtom.ts:61`)
  and Story's `InputOf` (`packages/testing/src/Story.ts:137`, from #485).
- `Commands.run(`: 73 lines in 20 files. User-facing: getting-started 23, company 12, side-by-side 6, docs-site 6,
  `AGENTS.md` 5. `Commands.plan` and `runPlan`: 21 lines, all in the core's tests.
- The transports do not call `Commands.run`. `@causalog/api` runs `definition.execute(input)` on decoded wire JSON
  (`packages/api/src/Rpc.ts:337`), and so does Story.
- Every input schema in examples and docs is ids (`Id.existing(…)`) plus `S.String` and `S.Int`, with no
  transformations or decoding defaults. For them, decoded and encoded differ only in the ids' brand.
- Every id a documented call passes comes from a result (`.ids.bookAdded`), and so is already branded.

**Options.**

| | Option | Call sites it touches | Breaks | Docs and template |
|---|---|---|---|---|
| A | **Decoded.** `run`, `plan` and `runPlan` take `Schema.Type`. `run` encodes and then decodes, so `Id.existing`'s lookup still runs and a cast id is still refused at run time (`InvalidInput`). `CommandAtom` and Story's `InputOf` follow. The transports keep their internal encoded path | the signatures (5); call sites only where a plain string is passed as an id, which is none in the docs and examples by reading, and e.g. `Commands.test.ts:104` (`{ book: mary }`), which becomes a `@ts-expect-error` | the types only, for code that passed unbranded strings | `AGENTS.md` rule 6 flips ("takes the decoded input; ids come from results"). No example line changes |
| B | **Both:** `run` decoded, `runEncoded` for transports and JSON | A, plus a new export | as A | a second way to run a command, against DR-68's "no second way". No in-repo caller needs it, since transports use `execute` |
| C | **Mixed:** decoded for id fields, encoded for the rest (critique's first variant) | as A | as A | a type rule (`Type` here, `Encoded` there) that needs explaining |
| D | **No change.** Encoded input, with a better `InvalidInput` message only (DX-6) | none | none | the wrong-tag id still compiles. `AGENTS.md` rule 6 stays |

**Recommended: A.** It makes the typed id pay off at the call where it matters, and it matches `Queries.run`
(with QR-1 both decode at run time and fail with `InvalidInput`). It changes no documented call site. B adds a
public function no caller needs. C is A with an extra rule to explain, and for every input schema in the
repository it gives the same type as A. If a transformed input schema shows up later (a `DateTime` field, say),
A's caller passes a `DateTime`, which is what a program holds anyway.

**Where decoding happens** (the owner's question). Input that comes over a wire is decoded at the server boundary
by `@causalog/api`, as today. Each surface hands the request's JSON to the command definition's internal `execute`
(`packages/api/src/Rpc.ts:334-337`), which decodes it with the command's input schema. The wire's type stays the
encoded one (`CommandRpc`'s `InputEncodedOf`). A local `Commands.run` takes the typed value. It encodes it with the
same schema and runs the same decode, so `Id.existing` still checks each id's tag and existence at run time. A
string cast to an id is refused there as `InputInvalid` (X-4's name for `InvalidInput`), the same as over the wire.

**Group: G3 #366.** **Scope:** it grows. The issue names only `Commands.run`. A also covers `plan`, `runPlan`,
`CommandAtom`'s input and Story's `InputOf` (newer than G3). Otherwise the five entry points disagree again.
`packages/causalog/AGENTS.md` rule 6 changes, so G3 carries a `create-causalog` changeset (the repository's rule).
G8 #371 is unchanged, but the wrong-tag type error A creates is the kind of message G8's "refusal aimed at the
parameter the user wrote" polishes.

## 4. AP-1 (#362): `Api.layerRpc` / `layerHttp` / `layerMcp` in one namespace

**What is decided.** Where the functions that serve an `Api` live and what they are called. Today:
- `Http.layer` serves HTTP and `Api.layerHttp` serves RPC (over HTTP).
- `Ai.toMcp` is a Layer named `to…`.
- `Api.toWebHandler` is RPC only, `Http.toWebHandler` HTTP only, and MCP has none.

Asked to "serve the Api over HTTP", an agent picks `Api.layerHttp` and gets NDJSON RPC (`07-surfaces.md` finding 1).
`docs-site/guide/serve.md:20-21` explains it in prose.

**Why before 0.1.** This is the serving code of every application, including the template's `server.ts` and
`api.ts`.

**On main today.**
- `@causalog/api`'s root exports three namespaces. `Api` has 17 names (`make`, `withRequestContext`,
  `withAuthentication`, `layerHttp`, `toWebHandler`, `Services`, `Requirements`, …). `Http` has 9 (`layer`,
  `toWebHandler`, `toHttpApi`, `openApi`, `openApiPath`, `commandsGroup`, …). `Ai` has 24.
- Since the critique, `Ai` also holds the proposal flow: `confirm`, `Proposals`, `ConfirmError`,
  `ProposalNotFound`, `PROPOSAL_TTL_MILLIS`. It also holds the tool-building parts (`CatalogueTools`,
  `FindOperations`, `RunOperation`, `FIND_LIMIT`, `runOperationFailure`).
- Uses: `Http.*` 38 occurrences in 17 files, `Ai.*` 73 in 12 files, `Api.layerHttp` and `Api.toWebHandler` 22 in 14
  files. They are in `packages/api` (src and tests), `packages/alchemy/src` (Cloudflare `serve`), `auth-oidc`'s
  tests, docs-site and the examples. User-facing: `guide/serve.md` 10, `identity.md`, `cli.md` and `deploying.md`
  1 each, the api README 3, getting-started 2 (`Http.layer` in `server.ts`, `Http.toWebHandler` in `api.ts`, and so
  the template), company 1 (`Http.commandsGroup`).

**Options.**

| | Option | Touches | Breaks | Docs and template |
|---|---|---|---|---|
| A | **One `Api` namespace** (the critique's shape): `Api.layerHttp` (HTTP and `/openapi.json`), `Api.layerRpc`, `Api.layerMcp`, `Api.layer` (all three, each can be turned off), `Api.toWebHandler` (one fetch for `Api.layer`), `Api.openApi`, `Api.toHttpApi`, `Api.toToolkit`. The proposal flow becomes `Api.confirm` and `Api.Proposals`. `Ai`'s tool-building parts leave the public entry. `Http` and `Ai` go | about 133 occurrences, in `api`, `alchemy`, `auth-oidc` tests, docs and examples | names. `Api.layerHttp` and `Api.toWebHandler` change meaning, from RPC to HTTP and to all three surfaces | template: 2 lines and the import. `serve.md`'s paragraph becomes a table of 4 calls. The root goes from 3 namespaces to 1 (budget −2) |
| B | **A namespace per surface**, as Effect does (`RpcServer.layerHttp`): `Http.layer`, `Rpc.layer`, `Mcp.layer` (with `Mcp.confirm` and `Mcp.Proposals`), and `Api.make`, `Api.layer`, `Api.toWebHandler` for all three | about the same sites | names. No name changes meaning except `Api.toWebHandler` | template: 1 line. Four namespaces to learn (budget +1) |
| C | **Rename in place:** `Api.layerHttp` → `Api.layerRpc`, `Ai.toMcp` → `Ai.layerMcp`, add `Api.layer`; `Http` and `Ai` stay | about 30 sites | the smallest | the trap goes, but three namespaces and "where is MCP" remain |

**Recommended: A.** One import and one place to look: `Api.` completes to every way of serving, and the surface is
the word after `layer`. That is what the guide wants to teach in one line. B is consistent too, but it splits one
`Api` value across four namespaces, and `Rpc` would sit beside the root's existing `CommandRpc` and `QueryRpc` types.
A's one hazard is that `Api.layerHttp` changes meaning. Before 0.1 it has 9 in-repo uses and no published ones, so
G4 converts all of them in one PR. A criterion makes the change visible: `Api.layerHttp` serves `/openapi.json`, and
`/rpc` answers 404 unless `Api.layerRpc` is mounted.

**Group: G4 #367** (AP-1 with AP-2 and AP-6, already there). **Scope:** it grows. The proposal flow (`confirm`,
`Proposals`, `ConfirmError`, `ProposalNotFound`, `PROPOSAL_TTL_MILLIS`) postdates the critique and needs the names
above. `Ai`'s tool-building internals (`CatalogueTools`, `FindOperations`, `RunOperation`, `FIND_LIMIT`,
`runOperationFailure`, `ToolName`, `Tools`) leave the public entry here, rather than waiting for AP-7 in G6. Alchemy's
`serve` (3 `Http`, 3 `Ai` and 2 `Api` sites) is in the same PR. G8's AP-5 (`Api.FailureOf`, `Api.InputOf`) then
lands in the one namespace.

## 5. CM-5 (#363): does the requirement builder survive?

**What is decided.** Whether `Requirement.make` keeps its second form. Without `over` it returns a `Builder`:
`.input(schema)`, then `.filters(…)` or `.resolvedFilters(…)`, then `.validate(…)` (`packages/causalog/src/Requirement.ts:198-288`).
A requirement made this way gives `handle` an `undefined` answer and is opaque to `Footprint.of`. Forgetting
`.input()` throws at run time (`:271-274`). DR-68 removed the command builder with "no second way", and this one
stayed.

**Why before 0.1.** It is public, in the root and the kit (`Requirement.make`, `Builder`, `FactReader`,
`MaterializedContext`). After 0.1 removing it takes a deprecation.

**On main today.**
- `Requirement.make` with `over`: 25 calls in 17 files, among them every user-facing one (getting-started 3,
  company 6, side-by-side 2, docs-site 2).
- The builder form: 29 calls in 14 files. All are in tests (core 16, testing 9) or JSDoc (core 3). One is in
  shipped code: the conformance suite's always-refusing requirement (`packages/testing/src/conformance/commandContract.ts:180-185`).
- `resolvedFilters` (unpinned filters from facts read first): 3 calls, all in the core's tests. No guide page, plan
  or example uses it. `docs/architecture/dynamic-placement.md` and the PR49 footprint thread list it only as "out of
  scope".

**Options.**

| | Option | Call sites it touches | Breaks | Docs and template |
|---|---|---|---|---|
| A | **Remove it.** `make` requires `over`. `Builder`, `resolvedFilters` and the builder's types leave the API. A check of the input alone becomes a schema check (`InvalidInput`), and a check over filters becomes a query | 29 builder calls (tests and the conformance fixture), 3 JSDoc blocks, `Footprint`'s unpinned-read case | an export nobody documents | none: no guide, example or template line uses it. `AGENTS.md` loses nothing |
| B | **Replace it** with `Requirement.custom(name, { input, reads, check, otherwise })`, one object | the same 29, rewritten to `custom` | as A, plus a new export | a second way, to document and teach |
| C | **Move it out of the public entry** (to `causalog/store/authoring` or the testing package) | imports only | the public name | none, but the `undefined` answer and the footprint blind spot stay in the codebase |

**Recommended: A.** No documented use exists, and its one distinct power (`resolvedFilters`, a read outside the
pinned context) is exactly what the footprint and the rules' lint cannot see. A named refusal over the input alone
can be `over` a query with no sources, or an input schema check. If a real case appears later, B can be added after
0.1 without breaking anything. Removing it after 0.1 would take a deprecation.

**Group: G6 #369.** **Scope:** unchanged. **Order:** CM-5 shares files with G3's refusal renames (CM-1, CM-4 rename
`refuse`, `otherwise` and `fails`, which the builder's calls also use). Removing the builder first saves G3
rewriting 29 calls that are then deleted. So CM-5 may go as G6's first PR, ahead of G3. It needs no other G6 idea.

## Interactions between the five

- **X-4 and CM-3, through CM-1.** The failure `run` returns for an input that fails its run-time check is
  `InputInvalid`, the same name as over a client (CM-2, AP-3). A conflict that outlives its retries is
  `AppendConflicted`. Author refusals (`BookAlreadyLoaned`) and library failures then follow one grammar in one union.
- **X-4 and RG-1.** With RG-1, "backlink" is the edge and "parent" is the event at the other end. X-4's names keep
  that split: `CausalParentMissing`, `ParentUnavailable`, `BacklinkTagInvalid`, `BacklinkMissing`, and the
  migration's `BacklinkMigrationThrew` and `BacklinkMigrationAnswerRejected`.
- **X-4 and AP-1.** `Ai.ConfirmError` is a union type, not a tag, so rule 4 names it: `Api.ConfirmFailure`, beside
  `CommandFailure`. AP-1 also moves `ProposalNotFound` and `UnknownOperation` (becoming `OperationUnknown`) into
  `Api`.
- **X-4 and CM-5.** The builder goes first (CM-5, ahead of G3), so its conformance fixture's
  `refuse("ClosedError", …)` is never renamed.
- **CM-3 and AP-1.** Neither needs a public encoded runner. The surfaces in AP-1's `Api` decode wire input and run
  the definition internally. So CM-3 B's `runEncoded` would have no in-repo caller.
- **RG-1 and AP-1** do not interact. Both land in G4, and RG-1 should go first in G4's PRs because it touches the
  core's folds, which AP-1 does not.

## The questions, as the PR asked them (all approved on 2026-12-23)

1. **RG-1 (#359):** `backlinks` on the read side (`event.backlinks.x`, `"backlinks.x"`), with `parents` kept on the
   encoded node and the wire, and "parent" for the event? **Recommended:** yes (A). G4.
2. **X-4 (#360), redrafted:** errors named like events: the subject, then what happened, ending in a participle
   or a state, with no `…Error` and no `…Failed`. One tag per condition the caller would act on differently. The
   19 `…Error` tags are renamed, split, merged or dissolved as §2 tables them (for example `PersistedStorageError` →
   `StorageUnreachable`, `StorageBusy`, `StorageRejected`). The `…Failed` verdicts become `DeployRefused`,
   `ModelUnverified` and `StoryDeviated`. The 15 names that do not fit are renamed (`InvalidInput` →
   `InputInvalid`). Protocol 10, with no previous-version shim. **Recommended:** A. **Alternative:** B (as A, but
   `InvalidInput` and `MissingCausalParent` keep their order). G3, whose scope grows.
3. **CM-3 (#361):** `Commands.run`, `plan` and `runPlan` (and `CommandAtom` and Story's `InputOf`) take the decoded
   input, still checked at run time, with no public `runEncoded`? **Recommended:** yes (A). G3, whose scope grows
   by those four.
4. **AP-1 (#362):** one `Api` namespace (`layerHttp`, `layerRpc`, `layerMcp`, `layer`, one `toWebHandler`,
   `confirm`, `Proposals`), with `Http` and `Ai` gone and `Ai`'s tool-building parts made internal?
   **Recommended:** yes (A). G4, whose scope grows by the proposal flow.
5. **CM-5 (#363):** remove the requirement builder, so `Requirement.make` takes `over` only, and let it land as G6's
   first PR, ahead of G3? **Recommended:** yes (A). G6.
