---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/sync": minor
"@causalog/alchemy": minor
---

The hub records each device's registry and judges deprecated tags by it (EV02). A handshake that names its `origin` has its `registry` kept as the device's presented registry; the device's next acknowledged sync records it, only forward (no tag's revision lower, no known deprecation lost). An event of a tag the hub's registry deprecates is refused (`AuthorizationError`, `metadata.refusal: "DeprecatedTagFromCurrentDevice"`, the refused verdicts' reason) when the device's recorded build knows the deprecation or is a build the hub does not know; it is accepted from a device recorded on an older build, or with no recorded registry. `Admission.make` takes `published` (the descriptions of the published registry builds), and `Sync.recentRegistries({ days })` lists the registries recorded for devices seen in the last 30 days by default. `Causalog.gate` takes `devices: { seen, published, days }` and fails a deploy whose registry would strand a recently seen device on a published build, ignoring any other fingerprint. `Registry.fingerprintOf(description)` is the fingerprint of a description. `DeviceLedger` replaces `recordFingerprint` with `present`, `record` and `seenSince`; a host's own ledger must add them. Stores: Postgres layout 6 and SQLite layout 8 add the ledger's `revisions`, `seen_at` and `presented` columns; memory and key-value stores keep them in their records.
