---
"causalog": minor
"@causalog/sync": minor
---

Admission's checks and budgets on the hub (SEC02, DR-22, DR-26). `Registry.define` takes `authoring: { device: { relation, at } }`: a `"device"` tag whose events the hub admits only when the write relation named `relation` (a key of `Admission.make`'s `relations`) holds for the author at the event its backlink `at` points to, as of the device's last acknowledged sync; otherwise the event is quarantined, and a revocation recorded after that sync does not count. `Admission.make` throws when the registry declares a relation it is not given. `Registry.lint` also warns `UnboundedField` on a string or array field of a `"device"` tag with no maximum length.

The hub now checks path agreements (`agree`) on a device's events (`PathAgreementFailed`), and answers a backlink outside the author's standing as it answers one to a missing event (`ParentUnavailable`, refused), holding the first in its quarantine, so admission is no existence oracle.

Budgets, as `Admission.make`'s `budgets` (DR-22's defaults): 2,000 events a chain, 64 ancestors deep inside a chain, 10,000 parked events a submission (only events waiting on a parent the hub holds nowhere); the hub's byte cap (`SyncMaxBatchBytes`) defaults to 8 MiB. Over any, the submission is refused whole with `BatchTooLargeError`, which names the budget (`budget`, `limit`, `count`). Devices send a chain over the default chain budgets as consecutive chains within them (`getPendingChains`' `maxChainEvents` and `maxChainDepth`).

The sync protocol is version 7 (window `[6, 7]`): version 5 devices are refused with `ProtocolTooOld`; a version 6 device gets `ParentUnavailable` as `MissingParentError`, `PathAgreementFailed` as a final `SyncPersistenceError`, and `BatchTooLargeError` without the new fields.

**Migrating:** a verdict reason or chain error of `MissingParentError` from a version 7 hub is now `ParentUnavailable`; a test that expected a standing failure to be answered `quarantined` now sees `refused` with `ParentUnavailable` (the hub still quarantines it). Declare each device tag's write relation where the application has one, and give `Admission.make` that relation.
