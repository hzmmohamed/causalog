---
title: "Glossary"
---

# Glossary

One word per concept, used on every page, in every name and in every error. The words below are the decided ones;
the [last table](#retired-words) lists the words they replaced, which no public name uses (a test fails on one).

## Events and the model

| Term | Meaning |
|---|---|
| **event** | One recorded fact: a tag, a payload and its backlinks, named by the hash of its content ([Define events](./events)) |
| **tag** | An event's kind (`BookAdded`), declared in the registry with its payload schema and its backlinks |
| **backlink** | A link from an event to an event it depends on, by name (`book`) |
| **registry** | The tags of a model, by domain (`Registry.define`) |
| **domain** | The registry's label for a group of tags. Definition time only; never read at run time |
| **model** | A registry with its commands, queries and rules (`Model.make`) |
| **`oneFactPer`** | Per tag: what makes two recordings one fact. A natural key (payload fields and backlinks), `"occurrence"` or `"content"` |
| **identity mode** | Per tag: `content` (equal content is the same fact) or `occurrence` (each recording is distinct; a nonce is added) |
| **id format** | The written, versioned rule that turns an event into its id |
| **personal field** | A payload field declared personal: it enters the id as a salted **commitment**, and its value lives in the **sidecar**, encrypted per **subject** |
| **erasure** | Destroying a subject's key, so its personal values can no longer be read anywhere; no id changes |

## Commands and their checks

| Term | Meaning |
|---|---|
| **record** | A command derived from its event (`Command.record`): named by the tag, its input the payload fields and backlinks, appending that one event. For a fact that is recorded, not decided |
| **requirement** | A domain rule a command checks when it decides, whoever the actor is (`.require`, `Requirement.make`); a refused command fails with the name the requirement gave `refuse` |
| **path agreement** | The append-time check that two backlink paths reach the same event, declared with the registry's `agree`; a broken one is `PathAgreementViolated` |
| **footprint** | A command's keys and reach: what it reads and what it appends (`Footprint`) |
| **conflict key**, **anchor** | A tag, a role path and an ancestor id: what two commands conflict on. The anchor is the id |
| **family** | All the keys of one anchor; placement's unit of ownership |
| **free tag** | A tag no command pins, derived from the footprints: appending it never conflicts |
| **commit token** | What a command returns so that a later read includes its events (`Queries.CommitToken`) |
| **reaction** | "When X happens, do Y": a name, the events it is given and a run that is given each (`Reaction.make`). The events its command appends take their seed from the trigger, so they are appended exactly once ([Reactions](./reactions)) |
| **cursor** | Where a reaction is in the store, saved after each event it handles (`Reaction.Cursor`) |

## Queries and positions

| Term | Meaning |
|---|---|
| **filter**, **leaf** | A filter expression, and one of its parts: one tag set and its narrowing |
| **role path** | The backlink path a `tracesTo` leaf follows (`via`); lineage with no path is written `anyRole` |
| **terminal tag** | A tag nothing backlinks; derived from the registry, never declared |
| **negating event** | An event whose presence turns a check from allow to refuse (a revocation, a return, a resolution). Derived; never pruned while its target is held |
| **cone** | The events that trace to an id: what a read or a selection's leaf names. It carries no authority |
| **position** | Opaque and store-issued: the point an append left the store at ([Queries](./queries#position-frontier-and-head)) |
| **frontier** | What an answer or a replica is up to: a position per source |
| **head** | A store's latest position; a query with no `upTo` answers at it |

## Identity and authorization

| Term | Meaning |
|---|---|
| **authentication** | Establishing who is acting: a credential becomes an actor ([Identity](./identity)) |
| **actor** | Who is acting and how they proved it; every command runs as one (`Actor`) |
| **permission**, **policy** | Authorization: who may act or read, checked as its own stage when a command runs |
| **relation** | An authorization relation: a grant tag with an **object** leg (what the grant is about) and a **holder** leg |
| **standing** | The set of objects an actor holds grants on; computed, never stored |
| **authoring class** | Per tag: who may author it on a device. `device` (observations, request events, acts within the author's standing) or `hub` (grants, admin acts, anything that changes authority). The default is `hub` |
| **request event** | An offline act that needs approval, recorded as "someone asked" (`…Requested`); a later command, run with authority, decides it |

## Stores, copies and sync

| Term | Meaning |
|---|---|
| **unit** | One store instance: a database, a file, an object, a phone |
| **authoring store**, **copy** | A store where commands append, and a replica of one cut at horizons |
| **horizon** | A tag where a copy's ancestor bodies stop; the one placement declaration in the registry |
| **stub**, **known id** | What a copy holds past a horizon. A stub is a direct parent's id, tag, ancestor ids and backlink paths, enough to accept a child under it; a known id is an ancestor's id and tag |
| **hub** | The server devices sync with ([Sync](./sync)) |
| **device** | A store that records offline and syncs with a hub |
| **selection** | What a device replicates from its hub: a filter built from parameters by `ReplicationStream.make`, and the state the device records for it (`SelectionState`, `SelectionProgress`). A selection may be a filter that is not a cone |
| **admission** | The hub's check on a synced chain: an authenticated author, the tag's authoring class, standing for device acts, size budgets. Never the full policy |
| **receive gate** | The hub's check of what a device may receive |

## Storage layout

Words of the design for how a store lays out its rows. Not every one has a name in the API yet.

| Term | Meaning |
|---|---|
| **storage class** | A per-tag physical layout policy inside a store |
| **columnar batch** | A storage class's wire unit: no ids, a digest of ids |
| **frame** | One message of the feed protocol |
| **retain** | How long classes and blobs are kept: hot, then archived, cold or deleted; on a device, for a duration, until held upstream, or pinned |
| **clusterBy** | The backlink a storage class clusters rows by |

## Verification

| Term | Meaning |
|---|---|
| **rule** | A statement over all reachable histories, verified by `Verify.model` (`Rule.always`, `Rule.stable`, `Rule.sometimes`) ([Verify](./verify)) |
| **`underMerge`** | On a rule: `"holds"` (it must hold after any merge) or `"needsCoordination"` (a merge can break it, so the commands that can are online only) |
| **law** | A property the library guarantees and tests, for stores, placement and access, named `law:<area>-<n>` |
| **story** | One sequence of commands, written by hand: given some events, when a command runs, then these events ([Stories](./stories)) |
| **milestone** | A published release of the library |

## Retired words

A word on the left is retired in that sense: a page or a name that uses it is out of date. Where a word is retired
in one sense only, the sense is in brackets, and the word stays in its other senses (a SQL row group, an anchor of a
conflict key).

| Retired word | Use instead |
|---|---|
| `sealed` | defined (`DefinedRegistry`) |
| `scope`, `scope root`, `replication scope` | cone, selection, family or unit, by what is meant |
| `ghost` | stub, known id |
| `graph` | the store, or its events and their backlinks |
| `group` (the registry's label) | domain |
| `invariant`, `precondition` (for a command) | requirement |
| `Authz.byCone`, `sync authorize` | permission, policy |
| `anchor` (for a relation's object leg) | object |
| `grant set` | standing |
| `CurrentActor`, `actor.strength.level` | actor (`actor.authentication.strength`) |
| `sync gate` | receive gate |
| `re-authorize on receipt` | admission |
| `sync-time re-authorization` | request event |
| `traits.leaf`, `leaf` (for tags) | terminal tag |
| `lane` (for a free tag), `write class`, `contexts: "never"` | free tag |
| `commutativity rule`, `commutes` | `agree`, path agreement |
| `sync selection` (for a cone) | selection |
| `Frontier` (the capability) | frontier |
| `safe frontier` | head |
| `sequence number` (in the core) | position |
| `sequence number to wait for` | commit token |
| `frame` (for a storage class's unit) | columnar batch |
| `keep`, `keepSynced` | retain |
| `anchor` (for a storage class's clustering) | clusterBy |
| `shreddable field` | personal field |
| `deleting personal data` | erasure |
| `identity: { key }` | `oneFactPer` |
| `merge: "required"`, `merge: "coordinated"` | `underMerge: "holds"`, `underMerge: "needsCoordination"` |
| `wave` (as a release) | milestone |
| `parents` (on the read side: a read event and a fold's selector) | backlinks (`event.backlinks.book`, `"backlinks.<key>"`, the type `Backlinks`); the encoded node and the wire keep `parents` |
| `registry:` (the option of `Model.make`) | `events:` |
| `RequirementFailed` | the refusal's own name (`BookAlreadyLoaned`), caught as `CommandRefused` |
| `store` (for the key-value port) | backing (`Kv.Backing`) |
