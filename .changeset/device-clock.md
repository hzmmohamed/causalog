---
"causalog": minor
---

A device clock (TM01, DR-23). `DeviceClock` on `causalog/store`: `DeviceClock.layer({ offset })` is a `Clock` that adds a fixed offset to the host clock; `DeviceClock.ntp({ query, every, maxRoundTrip, samples? })` keeps the offset fresh from an NTP-like query the application supplies (an Effect returning `{ serverTime, roundTrip }`; no network code in the core), reading each sample at the midpoint of its round trip, dropping samples over `maxRoundTrip` and taking the median of the last `samples` (default 8); `DeviceClock.offset` reports the current estimate. Migration records, projector failure records and the projector trace logger now read time from Effect's `Clock` instead of `Date.now()`/`new Date()`, so a `TestClock` or a device clock governs them.
