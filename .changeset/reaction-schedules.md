---
"causalog": minor
"create-causalog": patch
---

Schedules: one event per period (#674). `Reaction.schedule(tag, { events, every, missed? })` declares a time-bucket
event, and `Reaction.layerSchedules([...])` appends it as each period starts, on every replica. The tag declares
`payload: { bucket: S.String }`, no required backlink and `oneFactPer: ["bucket"]`, or `Reaction.schedule` throws,
naming the tag and what to declare. Each event's bucket is its period's start as an ISO instant in UTC, and its
`occurredAt` is that start, so replicas record each period once between them. `every` is a duration (counted from
1970-01-01T00:00:00Z) or an Effect `Cron` with a time zone (a Cron with none throws). After a stop, the missed
periods are recorded oldest first, or only the current one with `missed: "latest"`. React to the tag with `Reaction.make`.

`create-causalog`: the template's `AGENTS.md` describes schedules.
