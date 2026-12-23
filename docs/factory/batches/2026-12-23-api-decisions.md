# API decisions: the five naming questions (RG-1, X-4, CM-3, AP-1, CM-5)

**Status:** drafted for the owner's approval in one pass, as #423 did for batch 2 · **Base:** `main` at
`d1ec91a2` (2026-12-23, after #485) · **Issues:** #359 RG-1, #360 X-4, #361 CM-3, #362 AP-1, #363 CM-5 · **Source:**
the [public-API critique](../../evaluation/2026-12-15-public-api-critique.md) §4 and §5 and its module files ·
**Carried out by:** API clean-up groups G3 #366, G4 #367 and G6 #369 (G8 #371 is touched, not changed)

The critique names these five as the decisions the owner must take before groups 3 and 4 (§5, "Decisions the owner
would need"). Each is a choice between two consistent options. All five are open, with no comments, as of
2026-12-23. Each answer lands in `docs/decisions/README.md` as a DR- entry, in the PR that starts its group, as the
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
| 2 | #360 X-4 | error names with or without a suffix | **No suffix.** A name says what is wrong. `…Failed` only for a run that reports findings | G3 | none. The note must find real names for 10 of the 19 suffixed tags |
| 3 | #361 CM-3 | decoded or encoded input for `Commands.run` | **Decoded** (`Schema.Type`), still checked at run time. No public `runEncoded` | G3 | grows: `plan`, `runPlan`, `CommandAtom`, Story's `InputOf`, `AGENTS.md` rule 6 |
| 4 | #362 AP-1 | the surfaces in one namespace | **One `Api` namespace**: `layerHttp`, `layerRpc`, `layerMcp`, `layer`, one `toWebHandler`. `Http` and `Ai` go | G4 | grows: `Ai`'s proposal flow (newer than the critique) needs a home |
| 5 | #363 CM-5 | does the requirement builder survive | **No**: remove it. `Requirement.make` takes `over` only | G6 | none. It may land before G3 |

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

## 2. X-4 (#360): error names with or without a suffix

**What is decided.** One naming rule for every error class and wire tag. The G3 design note starts from it, and so
do the renames in ST-3, CM-1, CM-2, SY-2 and AP-3.

**Why before 0.1.** Tags are API and wire. `api/errors.md` says it: "renaming or removing a public tag is a breaking
change". Every one of them travels as `_tag` over HTTP, RPC, MCP and sync.

**On main today** (`api/errors.md`, 86 tags, 77 of them public):
- 58 public tags have no suffix (`InvalidInput`, `ConflictRetryExhausted`, `ModelInvalid`, `PathAgreementViolated`,
  `Unauthenticated`, …).
- 19 end in `Error`: `PersistedStorageError`, `EventNotFoundError`, `JsonLogicError`, `ChainExecutionError`,
  `EventNotFoundInRemoteError`, `SyncPersistenceError`, `ChainValidationError`, `AuthorizationError`,
  `BatchTooLargeError`, `EventTagMismatchError`, `MissingParentError`, `EventStoreSchemaPendingError`,
  `ChainTooLargeError`, `BacklinkMigrationError`, `ReplicationIntegrityError`, `PendingDependencyError`,
  `BacklinkTagMismatchError`, `PredicateEvaluationError`, `ReplicationStorageError`.
- 5 end in `Failed`: `VerifyFailed`, `StoryFailed`, `GateFailed`, `RequirementFailed`, `PathAgreementFailed`.
- The base classes are mixed: `Schema.TaggedError`, `Data.TaggedError` and plain `Error` (`JsonLogicError`,
  `ReducerValueNotInteger`, `TargetNotEmpty`). ST-3 and JL-1 already take this on in G3.
- Authors' refusal names have no suffix in the guide and the template (`BookAlreadyLoaned`, `BookOnLoan`). One
  conformance fixture writes `refuse("ClosedError", …)` (`packages/testing/src/conformance/commandContract.ts:181`).

**Options.**

| | Option | Renames | Call-site lines (files) | User-facing lines | Docs and template |
|---|---|---|---|---|---|
| A | **No suffix.** A name says what is wrong, in the domain's words (critique X-4 point 2). `…Failed` only for a run that reports findings (`VerifyFailed`, `StoryFailed`, `GateFailed`; TE-15) | 19 classes and tags | 978 (157); 512 of them are `PersistedStorageError` | 3 (docs-site) | the template is untouched. 3 guide lines change |
| B | **`…Error` on every class** (Effect's majority) | 58, plus the `…Failed` five | 1,490 (222) | 87 | `InvalidInput`, `ConflictRetryExhausted` and `ModelInvalid` change in the guide. Authors must be told to write `BookOnLoanError`, or their refusals read unlike the library's |
| C | **By kind** (checkable from the catalogue's `Kind` column): expected errors take no suffix, defects take `…Error` | 17 expected lose it, 21 defects gain it | 957 (156) + 394 (94) | 3 + 20 | two rules to learn, and an error that changes kind changes name |

**Recommended: A.** It is the majority already (58 of 77) and the critique's proposal. It is the cheapest for user
code (3 lines on the site, none in the template), and it is what refusals look like. After CM-1 a command's
failure union mixes the author's refusal names with the library's `InvalidInput` and `Conflict`. Under A they all
read alike, and under B the author's names are the odd ones out.

One finding the note must act on: stripping the suffix is not enough for 10 of the 19. `JsonLogic`,
`PersistedStorage`, `BacklinkMigration`, `ChainExecution`, `ChainValidation`, `PredicateEvaluation`,
`Authorization`, `ReplicationStorage`, `ReplicationIntegrity` and `SyncPersistence` would each name a thing, not
what is wrong with it. The note gives each a real name: for example `StorageFailed { reason, retryable }` (ST-3),
`Forbidden` (SY-2), `ChainInvalid`, `PredicateUnsupported`. The other 9 strip cleanly (`EventNotFound`,
`EventTagMismatch`, `MissingParent`, `BatchTooLarge`, …). SY-2's "one name per condition" also settles
`PathAgreementFailed` (sync admission) against `PathAgreementViolated` (the store).

**Group: G3 #366.** **Scope:** unchanged. The 10 real names are G3's note, approved there as the issue says.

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

- **X-4 and CM-3, through CM-1.** Under X-4 A, the failure `run` returns for a decoded input that fails its run-time
  check is `InvalidInput`, the same name as over a client (CM-2, AP-3). Author refusals (`BookOnLoan`) and library
  failures (`InvalidInput`, `Conflict`) read alike in one union. A suffix rule (X-4 B) would split them, or would
  change every refusal name in the guide and template.
- **X-4 and RG-1.** With RG-1 A, "backlink" is the edge and "parent" is the event at the other end. So X-4's renames
  keep `MissingParent` and `BacklinkTagMismatch`, and `BacklinkMigrationError` needs a name for what failed (for
  example `BacklinkUnresolved`), not "Migration". The note should use RG-1's split when it names these.
- **X-4 and AP-1.** `Ai.ConfirmError` is a union type, not a class. When it becomes `Api.ConfirmError` (or a renamed
  union), the note's rule should cover union type names too. The precedent is `CommandFailure`, which suggests
  `…Failure` for a union of failures (`Api.ConfirmFailure`), leaving the class names suffix-free.
- **CM-3 and AP-1.** Neither needs a public encoded runner. The surfaces in AP-1's `Api` decode wire input and run
  the definition internally. So CM-3 B's `runEncoded` would have no in-repo caller.
- **CM-5 and X-4, CM-1.** The conformance fixture's `refuse("ClosedError", …)` goes with the builder under CM-5 A,
  so X-4 does not rename it.
- **RG-1 and AP-1** do not interact. Both land in G4, and RG-1 should go first in G4's PRs because it touches the
  core's folds, which AP-1 does not.

## The questions, as the PR asks them

1. **RG-1 (#359):** `backlinks` on the read side (`event.backlinks.x`, `"backlinks.x"`), with `parents` kept on the
   encoded node and the wire, and "parent" for the event? **Recommended:** yes (A). G4.
2. **X-4 (#360):** no suffix on error names, and `…Failed` only for a run that reports findings, with G3's note
   giving real names to the 10 tags that strip to a bare noun? **Recommended:** yes (A). G3.
3. **CM-3 (#361):** `Commands.run`, `plan` and `runPlan` (and `CommandAtom` and Story's `InputOf`) take the decoded
   input, still checked at run time, with no public `runEncoded`? **Recommended:** yes (A). G3, whose scope grows
   by those four.
4. **AP-1 (#362):** one `Api` namespace (`layerHttp`, `layerRpc`, `layerMcp`, `layer`, one `toWebHandler`,
   `confirm`, `Proposals`), with `Http` and `Ai` gone and `Ai`'s tool-building parts made internal?
   **Recommended:** yes (A). G4, whose scope grows by the proposal flow.
5. **CM-5 (#363):** remove the requirement builder, so `Requirement.make` takes `over` only, and let it land as G6's
   first PR, ahead of G3? **Recommended:** yes (A). G6.
