---
"@causalog/kv": minor
---

Key-value layout migrations (MG02): the store runs numbered layout steps in place when it opens, each in three recorded phases (write the new keys, switch `meta:layout`, clean up the old ones), so an app update migrates a device holding unsynced events without draining it, and a crash at any point leaves a store that finishes on the next open. A layout newer than the code is refused with `StoreLayoutTooNew`, naming both versions. Layout 2 moves an event's sync state out of its record into a `synced:<id>` mark, so recording a sync outcome no longer rewrites the record; stores at layout 1 are migrated on open.
