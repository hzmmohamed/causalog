# Backlinks required of new events and absent on old ones

**Status:** design note, 2026-12-13, for todo AE13 (P12 of [`api-ergonomics.md`](api-ergonomics.md) §4.4), as
DR-73 asks before the build. Builds on DR-04 (`rev`, [`../spec/event-id.md`](../spec/event-id.md) §2) and DR-20
(the skew rules, [`evolution.md`](evolution.md) §2, decided 2026-12-13). Written in PR121; built in PR131, which
follows this note where it and its brief differ.

## Summary

A tag that already has stored events gains a backlink that **every event written from now on must carry**, while
the events written before keep their ids and read with it absent. Zooming in on a composite fact
(`api-ergonomics.md` §4.2: an onboarding that now names its device, uniform and access id) needs exactly this.
Today's `addBacklink` offers two states, neither of which fits (§4.4): `required: true` demands a `migrate` that
finds the backlink in every stored event's past, and `required: false` lets new events leave it out.

The design answers DR-73's two questions:

1. **How a store tells an old event from a malformed new one:** by the payload revision the writer recorded,
   `rev`. Adding such a backlink bumps the tag's revision to `r`; the backlink is required of events whose `rev`
   is `r` or later and not required of earlier ones (section 1).
2. **What a device on the older build sends meanwhile:** events at the old revision, without the backlink. Every
   store accepts them by `rev`; the hub, which also knows who sent them, accepts them while that device's
   **hub-recorded** fingerprint predates the change and refuses them as a defect once it does not (DR-20 rule 4;
   section 3).

The API is one more value of `addBacklink`'s `required`: `required: "from-now"`, with no `migrate` (section 4).

## 1. The marker: the recorded revision

**Adding the backlink bumps the tag's revision.** `registry.addBacklink(tag, { key, target, required:
"from-now" })` sets the tag's `revision` to one more than it was, exactly as `revisePayload` does, and records the
new value as the backlink's `requiredFrom`. The payload schema does not change, so stored payloads decode as
before; the bump is only the marker. Several such backlinks added in one release are several calls, each a bump
(`CourierOnboarded` at revision 0 gains `device` at 1, `uniform` at 2, `accessId` at 3); writers write the
latest revision and so carry all three.

**The rule, for an event `e` of the tag and a backlink `k` with `requiredFrom = r`:**

| `e.rev` | `k` present | `k` absent |
|---|---|---|
| absent (written before `rev` existed) | accepted | accepted: an old event |
| `< r` | accepted (see open question 3) | accepted: an old event |
| `r` ≤ `e.rev` ≤ the store's latest | accepted | **refused**: a malformed new event |
| `>` the store's latest | kept encoded, unread (DR-20 rule 2); not checked | kept encoded, unread; not checked |

An absent `rev` counts as revision 0 (`event-id.md` §2: such rows are read by shape), and `r` is always at least
1, so a row without `rev` is always old.

**Why `rev` and nothing else.** The id cannot carry the marker (an absent backlink is not in the preimage, so an
old event's id must not change), the occurrence time cannot (clocks skew, and an offline device writes today's
time with yesterday's build), and the store's arrival order cannot (replicas see different orders). `rev` is what
the writer's build says about itself, stored beside every event outside the preimage, read by every decoder
already. It is also what makes a device on an older build keep such events unread rather than misread them:
their `rev` is newer than its registry (section 2, replicated insert).

## 2. What each store does

Every store in the milestone does the same: memory, SQLite, Postgres and the key-value store. One shared check
(`checkRequiredFrom(registry, event)`, beside `checkReplicated` in `Replication.ts`) decides for both paths, so
the stores cannot diverge.

**On append** (a local writer, this build's registry). The writer encodes at the tag's latest revision, so
`rev ≥ r` always; an event without `k` is refused before anything is written, with a new structural error
`BacklinkMissing { eventTag, backlinkKey, rev, requiredFrom }` (in `StoreErrors.ts` and the error catalogue).
The types make this unreachable from typed code (section 4); the run-time check catches an untyped or
hand-built chain. Today no store checks at run time that a required backlink is present at all (only its
target's tag, `backlinkTagMismatch`); this check covers `from-now` keys only (open question 4).

**On replicated insert** (an event from a peer, any build). After `checkReplicated`'s hash, canonical-form and
parent checks, by the table in section 1: an event with `rev ≥ r` (and not newer than the store knows) without
`k` is refused with `BacklinkMissing` (a new member of the `ReplicatedEventRefused` union); an event with `rev < r` is accepted
either way. A store never looks at who sent the event: that is the hub's question (section 3). An event with a
`rev` newer than the store knows is kept encoded and unchecked (PR125), since its backlinks are declared by a
registry the store has not seen.

**On read.** Stored backlinks are returned as stored. A `from-now` backlink has no `migrate`, so an old event
reads with `k` absent from `parents`; a new event reads with it present. The typed reader sees `k` as optional
(`parents.device: Option<Id<"DeviceReceived">>` in the read types, as for an optional backlink today), since a
reader cannot know from the type which revision it holds. Lineage filters need no change: a present backlink is
in the event's closure like any other, and an absent one is in nobody's.

**Projections and queries** read what the store reads. A fold that needs the part from old events derives it
from the composite's key (the advice of `api-ergonomics.md` §4.3: give the parts the composite's key), not from
`parents`.

## 3. Skew: a device on the older build

A device on build n (registry without `k`) is offline when build n+1 (with `k` from revision `r`) ships. It
keeps recording onboardings at `rev = r − 1`, without `k`, and its own store accepts them. Then it syncs.

- **Every store accepts them by `rev`** (section 2): an old revision without `k` is an old event.
- **The hub also judges the sender** (DR-20 rule 4, applied to a revision instead of a deprecation). For an event
  at `rev < r` without `k`, pushed by a device: if the hub-recorded fingerprint of that device (recorded at
  pairing or at its last acknowledged sync, never the one it claims in the handshake) describes the tag at a
  revision below `r`, the event is accepted. If the recorded fingerprint already has the tag at `r` or later,
  the device runs a build that writes `k`, so an event without it at an old revision is malformed: it is refused
  as a defect, `BacklinkMissing` with `reason: "device-knows-revision"`.
- **The device updates while offline.** Events it wrote on build n are still queued. It pushes them on build
  n+1, but the hub's recorded fingerprint for it is still build n's until a sync is acknowledged, so they are
  accepted. The recorded fingerprint then moves forward, and only forward (rule 4).
- **Old devices read new events as unread.** On build n, a hub-relayed onboarding at `rev = r` has a revision its
  registry does not know: it is kept encoded, unread, reported once as `NEWER_REVISION`, synced onward, and
  decoded after the app updates (rule 2). This is the price of the marker: such a backlink makes the tag's new
  events invisible to devices not yet updated. Rule 1's deploy gate already refuses a hub registry that would
  strand a recently seen device's revisions; it is unaffected, since the hub still reads `r − 1`.

**No grace period.** An old device is accepted for as long as its recorded fingerprint is old, however long that
is; there is no cut-off after which old revisions from old devices are refused (open question 2).

**Where this lives.** The hub's sender check needs the recorded fingerprints of PR144 (EV02's second half). If
PR144 has not merged when PR131 starts, PR131 builds the store rule and leaves the hub case as an
`it.fails("PR144")` test, as its brief says.

## 4. The API

### 4.1 The recommended form

```ts
export const events = Registry.define({ /* … CourierOnboarded at revision 0, as in §4.1 of the study … */ })
	.addBacklink("CourierOnboarded", { key: "device", target: "DeviceReceived", required: "from-now" })
	.addBacklink("CourierOnboarded", { key: "uniform", target: "UniformIssued", required: "from-now" })
	.addBacklink("CourierOnboarded", { key: "accessId", target: "AccessIdIssued", required: "from-now" })
```

`required` takes three values: `false` (the default: optional for every event; `migrate` may derive it for old
ones), `true` (required of every event; `migrate` must derive it for old ones) and `"from-now"` (required of
events written from now on, absent on old ones; **no `migrate`**: the type forbids one). It is on both
`EventRegistry.addBacklink` and `DefinedRegistry.addBacklink`, the evolution methods of `Registry.define`'s
result; history is told in order there, which is what lets the call know the revision it bumps.

**Types.** `WithBacklink<…, "from-now">` adds a third backlink marker, `RequiredFromNow<Target>` (a brand like
`OptionalBacklink`). The key sets split by side:

- **Writers** (`DraftEventChain`'s `ChainBacklinks`, `Command.ts`'s record input, `CommandRegistry`): the key is
  required, as a `true` backlink. `Command.record` of the tag therefore gains a required input field: zooming in
  through the derived command is a breaking change to its callers, where the written command of §4.2 keeps its
  input.
- **Readers** (`Event.ts`'s `parents`, `Ancestors.ts`, `BacklinkMigration.ts`'s closure): the key is optional, as
  a `false` backlink.

Today one `RequiredBacklinkKeys` serves both sides; PR131 splits it into `WriteRequiredBacklinkKeys` and
`ReadRequiredBacklinkKeys` (and the optional counterparts), and runs the type benchmark before and after.

**At run time** the definition records `requiredFrom: r` beside the backlink (`backlinks[k]` holds the marker;
`revision` is `r`), and `addBacklinkTo` refuses `"from-now"` with a `migrate`, as the type does.

**What `Registry.describe` and the fingerprint say.** A `from-now` backlink is described as
`{ targets, union, required: true, requiredFrom: r }`; other backlinks keep today's three members, with no
`requiredFrom`, so the fingerprint of every registry that has no such backlink is unchanged (manifests recorded
under 0.1 stay valid; the description's version stays 1). `TagDescription.revision` becomes "the latest
revision, from `revisePayload` or a `from-now` backlink".

**What `Registry.evolution` reports.** Adding a `from-now` backlink with the bump is compatible, and reported as
nothing (the `zoom.test.ts` row of §4.3). Two new incompatibilities:

- `RequiredFromNotAfterRevision { tag, key, requiredFrom, deployed }`: in `next`, a `from-now` key that was not
  in `previous` has `requiredFrom ≤` the deployed revision of the tag, so events already written at that
  revision would be malformed. (Through the API this needs a hand-written description; the check is for the
  deploy gate, which compares descriptions.)
- `RequiredFromMoved { tag, key, from, to }`: a key's `requiredFrom` changed between the two, or a `from-now`
  key became `true` (old events lack it and there is no `migrate` in a description to say otherwise).

Turning a `from-now` backlink into an optional one is compatible: every stored event stays readable.

### 4.2 The alternatives

| Form | For | Against |
|---|---|---|
| **`addBacklink(tag, { …, required: "from-now" })`** (recommended) | One option on the method that already adds backlinks to stored tags; three values of one word read in words; the call is ordered, so it knows the revision it bumps | `required` is no longer a boolean |
| `addedLater("Tag")` in `Registry.define`'s literal (the §4.2 sketch) | Reads where the backlink is declared | The literal is not ordered against `revisePayload` calls chained after it, so it cannot know which revision it marks; a tag revised twice would mark the wrong one. A literal states the present, not history |
| `requiredFrom: "now"` beside `required` | Says the marker in its name | Two options that can contradict (`required: false, requiredFrom: "now"`) |
| `requiredFrom: 3`, an explicit revision | No hidden bump | The author counts revisions by hand; a wrong number is a malformed history (the case `RequiredFromNotAfterRevision` exists for) |
| A `revisePayload` option (`revisePayload(tag, { payload, upcast, backlinks })`) | The bump is visible as a revision | A payload revision with an unchanged payload and an identity upcast, for every such backlink |

## 5. The tests PR131 writes

Each on every store where it is a store's behaviour (the contract suite), else in the core's tests.

**Registry and types**

1. `addBacklink(…, { required: "from-now" })` bumps the tag's revision by one per call and records
   `requiredFrom`; `revisePayload` after it continues from the bumped revision.
2. A `migrate` with `"from-now"` does not compile (a type test) and throws at definition.
3. A writer's chain without the key does not compile; with it, it does (`*.test.types.ts`). A reader's
   `parents.<key>` is optional.
4. `Command.record` of the tag requires the key in its input (a type test).
5. `Registry.describe` gives `requiredFrom` on the key; the fingerprint of a registry without such a key equals
   its value on `main` before PR131 (a pinned string).
6. `Registry.evolution`: adding a `from-now` key reports nothing; `RequiredFromNotAfterRevision` and
   `RequiredFromMoved` are reported for the hand-written descriptions of section 4.1; turning it optional
   reports nothing.

**Stores (contract suite)**

7. Append without the key is refused with `BacklinkMissing` and nothing is written; with it, it is stored with
   `rev = r`.
8. Replicated insert: `rev = r` without the key is refused (`BacklinkMissing`); `rev = r − 1` without it, and a
   row without `rev`, are accepted and read with the key absent; `rev = r − 1` with it is accepted and read with
   it present.
9. Replicated insert of `rev = r` on a store whose registry is at `r − 1` keeps it encoded (`NEWER_REVISION`),
   and decodes it, with the key, after the registry gains it.
10. An old event and a new one both answer a query; `tracesTo(device)` finds only the new one.

**Hub (sync, PR144's fingerprints)**

11. A device whose recorded fingerprint has the tag below `r` pushes `rev = r − 1` without the key: accepted.
12. After a sync acknowledged with a fingerprint at `r`, the same push is refused as a defect
    (`device-knows-revision`); a claimed older fingerprint in a later handshake changes nothing.
13. A device updated while offline pushes its queued `rev = r − 1` events: accepted (its recorded fingerprint is
    still old).

**`zoom.test.ts`** (§4.3's rows, in `examples/company/test/`, on the company example's `CourierOnboarded`)

14. The tag `CourierOnboarded` and the ids of onboardings stored before the move are unchanged; the zoomed model
    reads them with `parents` of `{ depot }` only.
15. The registry gains three tags and three backlinks, and `Registry.evolution(before, after)` reports nothing.
16. The written command's input is still `{ name, depot }`; its name is unchanged.
17. An onboarding without the parts fails with the three refusals `DeviceNotReceived`, `UniformNotIssued`,
    `AccessIdNotIssued`, reported at once.
18. A new onboarding backlinks its three parts (read through `answers`, AE12) and is stored with the new `rev`.

**Done when (PR131).** Tests 1–18 pass (11–13 as `it.fails("PR144")` if PR144 has not merged); the company
example's outcomes are unchanged; the API report, changeset and error catalogue are updated; the type benchmark
before and after is in the PR body.

## 6. Open questions

Each has a recommended answer; PR131 builds the recommendation unless the owner says otherwise.

1. **The name.** `required: "from-now"`, or `"new"`, `"from-revision"`, `"going-forward"`? *Recommended:*
   `"from-now"`: it reads as English in the call (`required: "from-now"`), and the kebab case matches the
   library's other mode strings (`"content-per-run"`).
2. **A grace period for old devices.** Should old revisions without the key be refused from every device after a
   date, even one whose recorded fingerprint is old? *Recommended: no.* Events are facts (round-1 decision 1):
   an onboarding recorded offline on an old build happened, and refusing it loses it. A device that stays old for
   months is an operations question (`evolution.md` §3's support window refuses its protocol, not its events).
3. **An old event that carries the key.** A build at `r − 1` cannot know `k`, so an event at `rev < r` with it is
   odd, but its id hashes the key and its target's tag is checked. *Recommended: accept it and read it with the
   key present*; refusing it belongs to a general "undeclared backlink key" check, which no store makes today
   (`backlinkTagMismatch` returns `undefined` for an undeclared key) and which is not this todo.
4. **Run-time checks of other required backlinks.** No store checks at run time that a `true` backlink is
   present on append or replicated insert; only the types do, and a `true` key added later by `addBacklink` is
   legitimately absent on old events (its `migrate` supplies it). *Recommended:* PR131 checks `from-now` keys
   only; a general check (a `.add` backlink always, an `addBacklink(…, true)` key never) is a separate todo,
   recorded in PR121's body.
5. **When the hub's recorded fingerprint moves.** If a device pushes its queue across several acknowledged
   batches after updating, the first acknowledgement moves its fingerprint, and old-revision events in later
   batches would be refused. *Recommended:* the hub records the device's new fingerprint only at an acknowledged
   sync after which the device reports nothing pending from before; the same applies to rule 4's deprecations,
   so it belongs in PR144, which this note asks to adopt it.
6. **Deriving the backlink for old events where it can be.** Should `"from-now"` also accept a `migrate` that
   returns `Option`, presenting the key on old events whose past happens to hold it? *Recommended: not now.* It
   mixes two mechanisms in one key; add it when a model needs it.
