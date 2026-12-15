# Commands, requirements and the draft chain

Read at `bfffa9d5`. A model author reaches commands through the kit (`Model.kit(registry)` gives `Command.make`,
`Command.record`, `Requirement.make`, `refuse`) and runs them with the root namespace `Commands` (`run`,
`SuccessOf`, `ServicesOf`). The root also exports the namespace `Requirement` (the registry-first form), fifteen
command-related names (`CommandDefinition`, `CommandSuccess`, `CommandDomainError`, `CommandInfrastructureError`,
`CommandHandlerDefect`, `CommandName`, `InputOf`, `ReplyOf`, `ErrorsOf`, `RequirementFailed`,
`RequirementViolation`, `RequirementErrorInfo`, `UndeclaredEventEmitted`, `ActorBacklinkMismatch`,
`ChainExecutionError`) and the store errors a command can fail with. `DraftEventChain` is in `causalog/store`.
Compiler messages are tsgo against the built `dist/`.

Decided and not argued with here: one definition object, no builder chain (DR-68); `requires: (input) => […]`
read once with a stand-in (DR-69); `Command.record` (DR-67); `Commands.run` beside `Queries.run`
(`decisions/2026-12-api-ergonomics.md`, "left to the briefs"); authorization, requirements and authentication
separate.

## What reads well

- **The definition is a sentence**, and its module header says it aloud (`Command.ts:21`): "AssignPackage, online
  only, takes a package and a courier that exist, requires that the package is unassigned, emits PackageAssigned,
  and handles its input by adding the assignment."
- **`Command.record("CourierOnboarded", { offline: true })`** (`Company.ts:253`): half the commands of a real model
  in one line each, with no invented verb.
- **`Requirement.make(name, { over, holds, otherwise: refuse(tag, message) })`**: three properties, each a word a
  domain expert would use; the requirement's read is exactly its query's sources.
- **`requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })]`**: a parameter of the wrong tag does
  not compile; `handle` gets `{ answers }` by requirement name, typed by each query's answer.
- **`const { ids } = yield* Commands.run(LoanBook, { book, member, day })`** then `ids.loan`: the name given in
  the chain is the name in the result. `Queries.run(q, params, { after: result })` accepts the result as the
  commit token.
- **Required fields are required in the type**; leaving `offline` out is the first words of the error.

## What does not

### 1. A refusal cannot be caught by its name, and its name is not in the failure type

The JSDoc on `requires` says a requirement that does not hold "refuses the command with its error, which is in
the command's type" (`Command.ts:201-203`). The definition's type does carry it (`ErrorsOfRequires<Rs>`, the last
parameter of `CommandDefinition`). `Commands.run` drops it (`Commands.ts:51-55`):

```ts
const run = Commands.run(LoanBook, { book, member, day })
//    ^ Effect<CommandSuccess<…>, CommandDomainError | CommandInfrastructureError, EventStore | Identifier>
run.pipe(Effect.catchTag("BookAlreadyLoaned", () => …))
// error TS2345: Argument of type '"BookAlreadyLoaned"' is not assignable to parameter of type
//   '"ChainExecutionError" | "OptimisticLockError" | "PersistedStorageError" | "RequirementFailed" | "SchemaError" | …'
```

Every command fails with the same five tags. The refusal an author named with `refuse("BookAlreadyLoaned", …)` is
the string field `errorTypeName` of one class, `RequirementFailed` (`CommandBuilder.ts:119-130`), so handling it
is a string comparison the compiler does not check. The guide never shows handling one; the only call site is a
test that matches the object (`examples/getting-started/test/commands.test.ts:35`):

```ts
expect(refused.failure).toMatchObject({ errorTypeName: "BookAlreadyLoaned", message: "This book is on loan." })
```

`target-api.md` §4 promised the opposite: "Failures are typed: `ScanPackage` fails with `Forbidden |
DeviceWasReturned | ConflictRetryExhausted | MissingCausalParent`".

### 2. The same command fails with different errors depending on how it is called

From code, a conflict is `OptimisticLockError` and bad input is Effect's `SchemaError`. Through the generated
client the same two are `ConflictRetryExhausted` and `InvalidInput`, defined in `@causalog/api`
(`07-surfaces.md` finding 3, AP-3). An application that runs commands in process in tests and over RPC in the app
needs two error handlers for one command. `OptimisticLockError` also carries `expectedSequence` and
`actualSequence` as numbers in the root entry, where positions are opaque, and its message ("Expected 12 sequence
number but got 14") says neither what happened in the domain's terms nor what to do (re-read and run again;
`retryOnConflict` exists and defaults to 0).

### 3. Typed ids stop at the call

`Commands.run` takes the *encoded* input (`S.Codec.Encoded<D["inputSchema"]>`, `Commands.ts:50`): every id is a
plain `string`. Passing a member's id where a book's goes compiles and is refused at run time, as a `SchemaError`
whose message describes a regular expression or a lookup, not a tag. `Queries.run` takes the *decoded*
parameters (a branded id; a plain string does not compile) and validates nothing at run time
(`03-filters-queries-reducers.md` finding 5). Two sibling calls, opposite conventions.

### 4. Seven words for one refusal

`refuse(error, message)` makes a `Refusal`; the options interface is `Refuses`; a requirement's detailed rejection
is the class `Refused` (tag `"RequirementRefused"`); the list of extra ones is `alsoRefusesWith`; the property is
`otherwise`; the function that picks one is `fails`; what the caller gets is `RequirementFailed`, holding
`requirementName`, `errorTypeName`, `violations: RequirementViolation[]`; the metadata type is
`RequirementErrorInfo` with `defaultMessage`; and on the wire the Api calls it a `Refusal` again, a different type
(`packages/api/src/Rpc.ts`). The same literal is `error` in `refuse`, `errorTypeName` in the metadata and the
failure, and a `_tag` nowhere.

Two siblings in one options object also take their arguments in opposite orders (`Requirement.ts:299,304`):

```ts
readonly holds: (answer: A, params: P) => boolean
readonly fails?: (params: P, answer: A) => Refused
```

### 5. `Requirement.make` still has a second way

Without `over`, `make` returns a builder (`Requirement.ts:364-383`; checked: the result type is
`Builder<unknown, …>`):

```ts
Requirement.make("Name", { otherwise: refuse(…) }).input(schema).filters((input) => …).validate((input, ctx) => …)
```

DR-68 removed the command builder "with no second way". This one stayed, with `.resolvedFilters`, a `FactReader`,
`MaterializedContext`, and "Step 1 … Step 2 … Step 3" comments. A requirement made this way gives `handle` an
`undefined` answer, is invisible to `Footprint.of`, and can forget `.input()` (a run-time throw,
`Requirement.ts:272`). Nothing in the guide uses it.

### 6. `Command` and `Commands`, and three homes for a definition's verbs

`Command` (singular) exists only in the kit; `Commands` (plural) is the root namespace that runs one. The
compiler steers a newcomer the wrong way:

```
import { Command } from "causalog"
error TS2724: '"causalog"' has no exported member named 'Command'. Did you mean 'Commands'?
```

`Commands` has `run` and no `make`. The rule behind it is never stated and has an exception on each side:
definitions come from the kit, except `Rule` (root, free) and `Registry`; running comes from the root, except
that the root also exports `Requirement` and `Filter` as free, registry-first functions whose signatures differ
from the kit's of the same name (`Requirement.make(registry, name, …)`; `03-filters-queries-reducers.md` finding 1).

### 7. The type helpers at the root describe a command registry that no longer has a constructor

`InputOf<R, N>`, `ReplyOf<R, N>`, `ErrorsOf<R, N>`, `CommandName<R>` (`CommandRegistry.ts:200-227`) take a record
of commands and a name: `InputOf<typeof Company.commands, "AssignPackage">`. The command list is now a plain
array (`Model.make({ commands: […] })`), queries use `AnswerOf<typeof Query>` by value, and `Commands` has its own
`SuccessOf<D>` and `ServicesOf<D>` by value. Three spellings of "the X of this definition" in one package; the Api
adds a fourth (`07-surfaces.md` AP-5).

### 8. `requires` must not branch, and only a run can tell

DR-69's stand-in is a `Proxy` whose every property is itself (`Command.ts:293`). `requires: (input) =>
input.urgent ? [A] : [B]` is accepted when the command is defined (the stand-in is truthy), and dies on the first
non-urgent input with a defect: "requires returned [B] for this input, not [A] as when it was defined; the list
must be the same for every input". The message is good. The cost of the decision is that the type cannot say it,
and `String(input.x)`, a template literal or arithmetic on the stand-in fail in less obvious ways at definition.
A static list with mappers (`requires: [A.for((input) => ({ pkg: input.package }))]`) could not branch by
construction. Recorded as a cost of the decision, not reopened.

### 9. A chain of two events is not taught, and the chain's own API is from another era

No file under `docs-site/` or `examples/` uses `ctx.refs`, `ctx.input` or `.compose` (grep). A handler that
appends an event and a second one backlinking the first, the reason the chain exists, has no example. The class
itself (`DraftEventChain.ts:506`) is the one place the library says `create` instead of `make`
(`DraftEventChain.create(registry)`), has Java-style readers (`getRequiredInputs()`, `getDefinedNodes()`,
`hasUnsatisfiedInputs()`), an `add` overloaded on arity (named or anonymous), and a class comment whose
`@example` uses another application's tags (`ZoneCreated`, `ProjectCreated`, `organization`, `createdBy: userId`).
Its type-error idiom is `ChainTypeError<Msg> = { __error: Msg }` while `Command.ts` and `RegistryDefine.ts` use a
property whose name is the message.

### 10. The message that helps is on line four, behind a bundler's file name

A handler that adds a tag outside `emits` produces the right words, `"undeclared tags (add them to emits)"`, after
this (trimmed):

```
error TS2322: Type 'DraftEventChain<DefinedRegistry<EventsOf<{ …registry… }>>, …>' is not assignable to type
  'Effect<DraftEventChain<DefinedRegistry<EventsOf<{ …registry… }>>, …>>'.
  Type 'import("…/packages/causalog/dist/AliasTable-Bwtp7yO7").k<import("…/dist/index").DefinedRegistry<…>>' is not
  assignable to type 'import("…/dist/AliasTable-Bwtp7yO7").k<…>'. Two different types with this name exist, but
  they are unrelated.
    Property '"undeclared tags (add them to emits)"' is missing in type 'DraftEventChain<…>' but required in type
    '{ readonly "undeclared tags (add them to emits)": "BookReturned"; }'.
```

`k` is `DraftEventChain`: the declaration bundle exports it from a hashed chunk under a one-letter alias
(`dist/store.d.ts`: `k as DraftEventChain`), and the chunk is named after an unrelated module. See the main
document's cross-cutting section on types.

### 11. Small things that cost a first-time reader

- A record's event is named by its tag in camel case: `(yield* Commands.run(BookAdded, …)).ids.bookAdded`
  (`examples/getting-started/src/model.ts:31`). Guessable once told; nothing in the type's name tells.
- `Commands.run`'s requirement prints as `EventStore | Identifier`; `Identifier` is the actor
  (`08-auth.md` AU-1).
- `CommandHandlerDefect` is a root export of things a caller cannot catch (defects), there for documentation.
- `limits` and `advisory` are on the definition beside `description`; one is tuning, the other weakens
  consistency ("misused, it turns a requirement into a check-then-act race", `Command.ts:228`) and deserves a
  name that says so.

## Proposed shape

**Refusals are tagged errors of their own, and `run` fails with the command's (CM-1, with AP-4).**

```ts
// before
otherwise: refuse("BookAlreadyLoaned", "This book is on loan."),
…
const outcome = yield* Effect.result(Commands.run(LoanBook, input))
if (Result.isFailure(outcome) && outcome.failure._tag === "RequirementFailed"
    && outcome.failure.errorTypeName === "BookAlreadyLoaned") { … }

// after: same definition; the failure channel is the command's
Commands.run(LoanBook, input)
//  Effect<…, Refused<"BookAlreadyLoaned"> | InvalidInput | Conflict | StoreUnavailable, EventStore | Actor>
  .pipe(Effect.catchTag("BookAlreadyLoaned", (refusal) => …))   // refusal.message, refusal.requirement, refusal.subject
```

`Refused<Name>` is one class whose `_tag` is the refusal's name (a `Schema.TaggedError` made by `refuse`, so the
Api's wire schema and the in-process error are the same value). `RequirementFailed` remains as the envelope only
where several requirements failed at once, or goes: `violations` becomes `refusal.others`. `refuse` then returns
the class, and an author who wants fields writes the class by hand, which `target-api.md` §4 sketched
(`class DeviceWasReturned extends S.TaggedError…`).

**One failure vocabulary for every way of calling (CM-2, AP-3).** `InvalidInput` (wrapping the `SchemaError`, with
the field path and, for an id, "no BookAdded with this id" or "this id is a MemberRegistered") and `Conflict`
(today's `ConflictRetryExhausted`; no sequence numbers) live in the core; `OptimisticLockError` moves to
`causalog/store`.

**`Commands.run` accepts typed ids (CM-3).** Input typed as the decoded type where the field is an id
(`EventIdBrand<"BookAdded"> | string` is not a gain; the proposal is `S.Schema.Type` for id fields and encoded for
the rest, or two functions: `Commands.run` decoded, `Commands.runEncoded` for transports).

**One refusal word list (CM-4).** `refuse(name, message)`; `otherwise`; `alsoRefusesWith` → `or: [refuse(…)]`;
`fails` → `detail: (answer, params) => …` in the same order as `holds`; `errorTypeName` → `_tag`/`name`;
`Refuses` and `RequirementErrorInfo` unexported.

**The requirement builder goes, or gets a name (CM-5).** A requirement over input alone is a schema check on the
input (`S.String.check(…)`), and one over filters that are not a query is a query. If a case survives, it is
`Requirement.custom(name, { input, reads, check, otherwise })`: one object, like everything else.

**The rule, stated and without exceptions (CM-6).** Everything a model *defines* comes from the kit, `Rule`
included; the root has what *runs* one (`Commands`, `Queries`) and what is not typed by a registry (`Registry`,
`Model`). The root's free `Filter` and `Requirement` values leave (their types stay). A root type-only `Command`
with a JSDoc line turns "Did you mean 'Commands'?" into a hover that says where `Command.make` is.

**Helpers by value (CM-7).** `Commands.InputOf<typeof LoanBook>`, `Commands.SuccessOf<…>`,
`Commands.FailureOf<…>`; the registry-and-name forms leave the root.

**The chain (CH-1, CH-2).** A guide section "A command that appends two events" with `ctx.refs`;
`DraftEventChain.make`; `chain.required`, `chain.defined` as properties; the class example rewritten with the
library model's tags.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| CM-1 | A refusal is a tagged error named by `refuse`; `Commands.run`'s failure type is the command's own | L | yes | high | 1 |
| CM-2 | `InvalidInput` and `Conflict` in the core, the same from code and from a client; `OptimisticLockError` to `causalog/store`, without sequence numbers at the root | M | yes | high | 2 |
| CM-3 | `Commands.run` typed by decoded ids (or `run` / `runEncoded`); an id of the wrong tag does not compile | M | yes | med | 3 |
| CM-4 | One word list for refusals; `holds` and `detail` take `(answer, params)` in one order | S | yes | high | 4 |
| CM-5 | Remove the requirement builder overload, or replace it with `Requirement.custom(name, { … })` | M | yes | med | 5 |
| CM-6 | "Definitions from the kit, running from the root", with `Rule` in the kit and no free `Filter`/`Requirement` values at the root; a type-only root `Command` with a pointer | S | yes | high | 6 |
| CM-7 | `Commands.InputOf/SuccessOf/FailureOf<typeof command>`; drop the `(registry, name)` helpers from the root | S | yes | high | 7 |
| CM-8 | A lint in `Model.make` (or a dev-mode second call with a different stand-in) that catches a branching `requires` before the first run | S | no | med | 8 |
| CM-9 | `advisory` renamed for what it gives up (`unpinned`, with the reason required); `limits` under `tuning` | S | yes | low | 11 |
| CM-10 | `OptimisticLockError`/`Conflict` message that names the read that changed and says "run the command again" | S | no | high | 2 |
| CH-1 | A guide section and a compiled example for a two-event chain (`ctx.refs`), and for composing chains | S | no | high | 9 |
| CH-2 | `DraftEventChain.make`; property readers; one type-error idiom (property-name message); example with the library's tags | S | yes | med | 9 |
| CH-3 | The `emits` mismatch as the *first* line: check the chain's tags in `handle`'s parameter position, not through the return type | M | no | low | 10 |

## Where the shipped API diverges from target-api.md

- §4 `fails: ({ issue }) => new DeviceWasReturned({ issue })` (a tagged error class per refusal) shipped as
  `otherwise: refuse(tag, message)` with a string name. The typed failure union it promised did not ship.
- `ConflictRetryExhausted` as "the one public name for a conflict … `OptimisticLockError` stays internal": the
  root exports `OptimisticLockError`; `ConflictRetryExhausted` is in `@causalog/api` only.
- `Commands.run` returns `{ ids, all, appended, position, reply }`, not `{ ids, token }`; the result itself serves
  as the token.
- `requires: (input, path) => […path(input.shift).deviceIssue…]` (`PathRef`) is not built; `requires` takes the
  input only, and `handle` gets `{ answers }` (AE12, shipped earlier than planned).
- `Commands.merge` / `Commands.of(registry, […])` do not exist; the model takes a list.
- Actor backlinks are filled by the pipeline as sketched; a handler that needs the actor's *value* reads the
  service (`Effect.service(Courier)`, `Company.ts:285`).

## Not verified

- CM-1's type cost (a union per command in `Commands.run`'s error) was not benchmarked.
- Whether `Effect.catchTag` narrows cleanly on a class whose `_tag` is a generic literal was not prototyped here;
  `Schema.TaggedError` per refusal (generated by `refuse`) is the fallback that certainly does.
- The exact `SchemaError` text for an `Id.existing` id that names no stored event was not triggered.
