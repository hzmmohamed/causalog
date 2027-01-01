---
"@causalog/sqlite": patch
---

Every statement of the SQLite store fits a Cloudflare Durable Object. A read, count, subscription, reducers'
statement, pending-chains filter or append's conflict check whose filter would bind more than `maxBoundParameters`
now binds its values as one JSON array, so on `Sqlite.layerDurableObject` a filter of 120 tags, 250 ids or 60 payload
conditions, a record of many reducers and an append of hundreds of events checked against a context all run (they
failed with "too many SQL variables"). An `and` or `or` of more than 32 parts is grouped, so no expression nests past
the object's 100 levels. On Node, with the default options, statements are unchanged.
