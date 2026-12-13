# Milestone 0.2: the owner's decision card

One pass for the owner before (or while) milestone 0.2 runs. Each entry is a decision of the register
([`docs/decisions/README.md`](../../../decisions/README.md)) still **recommended**, not accepted: what it says, the
recommendation, and which 0.2 briefs assume it. Every brief is written as if the recommendation were accepted; a
brief that depends on one says so in a box at its top.

**How to accept.** Accepting is owner action **OA-6** of the [README](README.md): in one small docs PR, move each
accepted row of the register's "0.2 (sync and phones)" table to **decided 2026-12-…** (owner accepted), and mark the
plan's acceptance todos **EV01**, **RW01**, **SEC01** and TM01's acceptance half done in the plan's "Done, withdrawn,
merged and split" section. A decision the owner changes instead of accepting: write the change in the register row,
and the briefs listed under it are revised before they launch.

Already decided and not on this card: DR-26 (standing as of the last acknowledged sync; quarantine), DR-27 (the actor
and the authentication port in 0.2), DR-73 (`{ answers }` after 0.1; the AE13 design note), DR-04 (the id format, with
`rev`), DR-15 (no compatibility kept).

| Id | One line | Recommendation | Blocks (0.2 briefs) |
|---|---|---|---|
| DR-20 | Evolution and skew rules | Accept | PR121, PR125, PR131, PR144, PR147 |
| DR-21 | Protocol versioning: the hub supports the current and the previous version | Accept | PR113, PR122, PR128, PR132–PR148: the whole sync track (accept this one first) |
| DR-22 | The threat model and admission budgets | Accept, budgets as options | PR145, and PR148 through it |
| DR-23 | Time policy; `ClockAhead` quarantines, never refuses | Accept | PR117, PR146 |
| DR-24 | History rewrites keep old ids as aliases; salts from a rewrite key | Accept | PR120, PR141 |
| DR-25 | Wire field names: `deviceId` → `origin`, push selectors as data, neutral header names | Accept | PR132, and PR133–PR148 through it |
| DR-40 | Authentication names (`Authentication`, `Principals`, `CredentialStore`, `Identity`; "account") | Accept | PR118, and PR136–PR140, PR144–PR148 through it |

## DR-20. Evolution and skew rules (todo EV01)

**What it says.** `docs/architecture/evolution.md` §2: (1) the hub's registry is a superset of every device's, and
a deploy that would strand a recently seen device fails at `Graph.gate`; (2) a store keeps what it cannot decode
(an unknown tag, or a recorded `rev` newer than its registry knows): stored encoded, skipped by queries, reported
once to `onUndecodable`, kept for onward sync; (3) no "ignore unknown fields" mode: payload decoding refuses excess
properties, and `rev` selects the revision; (4) a deprecated tag from a device whose **hub-recorded** fingerprint
predates the deprecation is accepted, from a device that knows the deprecation it is refused as a defect; the
fingerprint a device claims is never trusted; (5) command inputs and query folds carry a version, the previous one
kept decodable for the support window; (6) keys and indexes read payloads decoded at the latest revision.

**Recommendation.** Accept.

**Blocks.** EV02 (PR125, PR144), EV03 (PR147), AE13 (PR121, PR131: the design note reads rules 2 and 4).

## DR-21. Sync protocol versioning (in SP01)

**What it says.** `evolution.md` §3: one normative spec, `docs/spec/sync-protocol.md`, describing today's wire as
version 1; the handshake carries `protocolVersion`, the registry fingerprint and revisions, and the id format
version; a hub supports the current and the previous protocol version; an older device is refused with
`ProtocolTooOld` (and the minimum version), a newer one with `ProtocolTooNew` (hubs deploy first); recorded
version N−1 traffic replays against a version N hub in CI. Every later wire change edits the spec and bumps the
version in the same pull request.

**Recommendation.** Accept.

**Blocks.** SP01 (PR113), and through it the whole sync track: T12 (PR122, PR128), T44b (PR132) and every PR after
them (PR133–PR148). It is the decision to accept first: nothing on the milestone's critical path starts without it.

## DR-22. The threat model and admission budgets (todo SEC01)

**What it says.** `docs/architecture/threat-model.md` as amended in round 2: parties and trust boundaries (§1–2);
admission on every synced submission, per-event verdicts, the admitted prefix commits (§3); refused whole for an
anonymous submission or one over budget; refused per event for a forged, non-canonical or detached event, a
`hub`-class tag (`AuthoringClassRefused`), an actor backlink that is not the authenticated actor (`AuthorMismatch`),
a broken path agreement; **quarantined** (stored, excluded from folds, accepted or rejected by a hub command) for
write authority, standing and future skew. Budgets are options with these defaults: 2,000 events a chain, 64
ancestors deep inside a chain, 10,000 parked events a device, 8 MB a request.

**Recommendation.** Accept, with the budgets as options whose defaults are the four numbers above.

**Blocks.** SEC02's second half (PR145), and V11 (PR148) through it. The quarantine mechanism (PR140) rests on DR-26,
already decided.

## DR-23. Time policy (todo TM01's acceptance)

**What it says.** `threat-model.md` §5: claimed time (`occurredAt`, hashed) orders folds; recorded time
(`stored.persistedAt`, the hub's receipt time) is never hashed and is what authorization uses; commands read time
from Effect's `Clock`, never `Date.now()`; devices provide an NTP-corrected `Clock`; the hub **quarantines** an event
whose claimed time is more than 5 minutes ahead of its own recorded time (`ClockAhead`, an option) until its clock
passes the claimed time or a hub command accepts it, and never refuses it; events far in the past are accepted and
flagged in `syncProgress` when older than the device's last acknowledged sync.

**Recommendation.** Accept.

**Blocks.** TM01's code (PR117), TM02 (PR146).

## DR-24. History rewrites (todo RW01)

**What it says.** `evolution.md` §5: a rewrite is a new history plus an alias table. `Rewrite.plan(store,
transform)` computes the new events parents-first and an `old → new` map; it is applied to a copy, verified (every
new event re-hashes; every registered query over the rewritten store equals the query over the original mapped
through the aliases, for queries that do not read the changed fields), then swapped in. `getById(old)` returns the
new event with `aliasOf: old`. The alias table syncs to devices. Salts that a rewrite introduces derive from
`HMAC(rewriteKey, oldEventId)`, never at random. A rewrite is an operation recorded in the layout record, not an
event.

**Recommendation.** Accept.

**Blocks.** RW02 (PR120, PR141).

## DR-25. Field names of the sync wire (in T44b)

**What it says.** As T44's body (`docs/plans/2026-12-10-rebuild-todos.md`, T44) writes them: `deviceId` becomes
`origin` on the wire and in the API; the RPC protocol header and the span attribute prefix become options with
neutral defaults (`x-ges-rpc`, `ges.sync.*`); `PushSettings` and `StandingScope` become a list of named selectors
with priorities, supplied by the caller (push selectors as data).

**Recommendation.** Accept as written.

**Blocks.** T44b (PR132), and every sync PR after it. PR132 is on the critical path; a change here is cheapest
before it starts.

## DR-40. Authentication names (moved from 0.4)

**What it says.** `docs/architecture/authentication.md` open question 1: the names `Authentication` (the port),
`Principals` (resolving root events), `CredentialStore`, `Identity`; "principal" for the root event, "actor" for the
request's value, and "account" for the default principal (rather than Yielded's "subject").

**Recommendation.** Accept.

**Blocks.** I02 (PR118), and through it I03 (PR136), SEC04 (PR137), I05 (PR138), I06 (PR139) and the admission
PRs that read the actor (PR140, PR144–PR148).

## Owner choices inside briefs (defaults, not decisions)

These are not register decisions; each brief takes the default and records it in its PR body. The owner may
override any of them by editing the brief before it launches.

- **PR139 (I06):** JWT verification with `effect/jose` (in `effect` 4.2.1), so the adapter adds no third-party
  dependency.
- **PR114 (T31):** the key-value store is built directly as the workspace package `graph-eventstore-kv`, so T44b
  (PR132) only builds the sync package (the plan's T44b entry is amended in this planning PR).
- **PR127 (UI01):** atoms are `effect/reactivity`'s `Atom` (in `effect` 4.2.1), no new dependency; the entry is
  `QueryAtom.make` in the atom package rather than `Query.atom` on the core (`queries.md` §9's sketch).
- **PR126 (U03):** the CLI is a `bin` of `graph-eventstore-api`, built on `effect/cli`.
- **PR132 (T44b), PR137 (SEC04), PR141 (RW02), PR142 (T51), PR144 (EV02):** wire changes beyond DR-25 (results per event,
  `origin`, the handshake's fields) are written into `docs/spec/sync-protocol.md` with a version bump each, under
  DR-21's window.
