---
"causalog": minor
"@causalog/sync": minor
"@causalog/testing": minor
---

Devices split long chains by the hub's own chain budgets, not only DR-22's defaults (#350). Sync protocol version 9 (the window is now [8, 9]; version 7 is refused with `ProtocolTooOld`): `Handshake`'s answer carries `budgets: { chainEvents, chainDepth }`, the hub's own (`Admission.make`'s `budgets`) or the defaults (2,000 and 64); a version 8 answer has none. `drainPending` and `SyncWorkerLive` take the budgets their handshake learned and the push scheduler cuts each chain within them (`PushScheduler.nextBatch`'s new `chainBudgets`, `PushBudget`'s `chainBudgets`); a device that learns none cuts by the defaults, as before. A hub that lowers its chain budgets no longer refuses a long chain whole on every resend from a version 9 device.

`causalog/internal` adds `ChainBudgetsSchema` and `ChainBudgets`, and `HandshakeResponse` gains the optional `budgets`. `SyncServerService` gains `chainBudgets`, the budgets it holds submissions to. `@causalog/testing`'s in-process hubs announce them as the RPC hub does.
