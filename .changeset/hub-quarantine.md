---
"causalog": minor
"@causalog/sync": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
---

Admission's verdicts are per event, and the hub keeps a quarantine (SEC02, first half). `Admission.judge` runs a list of checks over a pushed chain's events (the hub's own: canonical form, content address, already held, parents held, standing; then the application's, `Admission.make(registry, { standing, checks })`): each event is admitted, quarantined or refused, its descendants in the submission follow it, and the admitted events are stored. A chain fails whole only for its structure or when every event is refused; otherwise its result carries every event's verdict, the token when one was admitted and the first refusal's error.

A quarantined event is held apart from the log, with its reason, the device's `origin` and when it was received, in the new `QuarantineStore` port (`causalog/internal`), which every store layer that provides `SyncInbox` now provides: a `<table>_quarantine` table on Postgres (layout 8) and SQLite (layout 11), its own keys on the key-value store, a map in memory. No read of the log, fold or sync fetch sees it; an event pushed later that backlinks it is quarantined too. An event backlinking an event outside the actor's standing is now **quarantined, not refused** (`AuthorizationError` remains for a call with no authenticated actor).

`Quarantine` in `@causalog/sync/hub` (the `@causalog/sync` budget is raised by one, to 16, for it): `Quarantine.list()`, `Quarantine.accept(eventId)` (stored in the log at the current position; `ParentStillQuarantined` while a parent is held) and `Quarantine.reject(eventId, reason)` (appends a `QuarantinedEventRejected` event naming it; include `Quarantine.events` in the registry: `Registry.define({ …, Quarantine: Quarantine.events })`). The hub's `SyncServer` now needs `QuarantineStore`. The sync protocol keeps its version: `quarantined` was already version 2's.
