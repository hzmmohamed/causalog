# The sync device: design notes

The device modules of `@causalog/sync` (`packages/sync/src/device/`) open with what each module is for and an
example that compiles. The reasons behind their shape live here. Each section names the module it explains.

## The residual is constructed, not configured (`PushScheduler`)

The push ladder, top first: the one-shot requests (`requestSync`), the standing push selectors by priority (DR-25),
and the residual, everything still pending. `PushScheduler.make` builds the residual itself, and there is no way to
remove it. Without it, an event outside every declared selector would never upload: the single most data-loss-shaped
thing in the push design.

What `deadline` (`holdBack` in `Sync.layerDevice`) moves is the residual's *window*, not its existence:

- absent: the `All` window, so the backlog drains whenever there is a connection;
- set: `olderThan(deadline)`, the floor: work older than the deadline uploads whenever there is a connection, and the
  rest waits for a selector or a request.

## Preemption is free (`PushScheduler`, `PushWorker`)

A retry is idempotent re-discovery: a chain the hub has not acknowledged is still pending, so the next pass finds it
again, and there is no in-flight state to cancel. The worker asks `nextBatch` once per cycle, so work a selector ranks
first, written in the middle of a backlog drain, waits at most one submit. **Batch size is therefore a latency knob,
not a throughput one**, and `maxEventsPerBatch` caps a submit in events for the same reason.

The worker holds none of this judgement: it asks the scheduler what to send, sends it, and records the verdicts. "This
delivery round, now" is a request to the scheduler, never a change to the loop.

Time is a push *selector*, never part of a selection. A selection must be closed under ancestors, and
`occurredAt > T` is not (an event at T+1 routinely backlinks one at T−5h). A window is safe on the push side only
because the unsynced-ancestor closure in `getPendingChains` repairs whatever the window cuts. `Since` and `OlderThan`
are relative to now and re-evaluated at every arbitration; `Between` is pinned when it is made, which is why it is a
variant of its own.

## Why a selection's key is derived rather than structural (`ReplicationStream`)

`Data.struct` and `Data.Class` give structural `Equal`, but field-wise through `Equal.equals`, and a plain
`readonly string[]` compares by reference. Seeds are full of id arrays (`tracesTo: { Delivery: [id] }`), so two
descriptors built from equal but distinct arrays would not be `Equal`: exactly the `Atom.family` refetch-loop
footgun.

So a selection's identity is a **content address of its canonical seed set** (`deriveStreamKey`). One derivation has
three uses: the `Atom.family` key (a plain string, always structurally equal), the stream-state persistence key, and
`filterKey` as the peer-to-peer replication design defines it, the value a connection-based implementation would put
on the wire.

## What "converged" guarantees (`Replicator`)

> Every backlink of every locally present event in the selection resolves locally.

Closure is affordable because `FetchByFilter` already returns each event's `flatIds`: the transitive ancestor set is
already on the wire. Filling it costs one extra batched round trip on a cold selection and nothing afterwards, since
membership is a single indexed lookup per id.

The descriptor describes a selection and the replicator interprets it. A descriptor never learns *how* replication
happens, so a connection-based protocol would replace only the `Hub` implementation and leave every selection
untouched.

## The watermark per seed (`StreamState`)

Stream state holds two kinds of record, deliberately not a history table:

- **a watermark per seed** (`convergedAt`, `remoteCount`). It is load-bearing, not a cache: `Replicator.probe`
  compares the remote's current cardinality with the one recorded here at the last convergence. Without it there is
  nothing sound to compare against, because local counts drift on their own as the device authors its own events. It
  also buys a freshness time-to-live (`isFresh`), so a cold start does not fire a probe per selection before anything
  renders, and an honest offline "reference data as of 14:32".
- **a record per selection**: `lastProbeAt`, and a capped ring of the runs that moved events. Observability only, and
  it earns its place because a device in the field has no remote logs. A run that moved nothing is not recorded;
  `lastProbeAt` already says "we looked and there was nothing". A run's duration is a `Duration` in the type and is
  stored as `durationMs`, in milliseconds.

A selection is a union of seeds, and what a watermark certifies ("this seed's remote set, and its closure, were local
as of T") is a fact about one seed. Filed per seed, a change to a selection's definition leaves exactly the new seeds
unconfirmed (`unconfirmedSeeds`), and a selection of which some seed has converged is not cold (`isCold`): a device
can serve it stale while offline, rather than fail. Filed under the selection's key, a hash of its whole definition,
every change to the definition, and every change of a parameterized selection's parameters, would discard what the
device knew about the seeds that had not changed.

Probe *history* is deliberately absent: "nothing new" is by far the most common outcome, and there would be thousands
of them.

## The namespacing rule (`StreamState`)

Stream state is **local, per store, and ephemeral**, the same category as `is_synced`, and it must never enter an
event's hash. More sharply: a persisted watermark MUST be namespaced by the same identity as the event store it
describes. A watermark that outlives its database asserts convergence over events that are no longer there.

`layerKv` makes the rule structural rather than a convention: its keys (`ges:ss:<stream key>` for selection records,
`ges:sw:<seed key>` for watermarks, `ges:sc:<seed key>` for cursors) are in the same key space as the events'
(`ges:e:`, `ges:m:`). Clearing the store clears the watermarks, and another user's store is another file.

What persistence buys is narrower than it looks. Losing the state costs one probe per selection, in the safe
direction, since an unconfirmed seed reports "not fresh". What it does buy is the offline case: a selection whose
seeds converged before serves its local closure and reports `stale`, where without persistence a restart while
offline would turn it back into a hard failure.
