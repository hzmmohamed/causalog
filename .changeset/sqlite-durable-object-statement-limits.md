---
"@causalog/sqlite": patch
---

The SQLite store's statements fit a Cloudflare Durable Object's limits, with one exception below. A read, count, subscription, reducers'
statement, pending-chains filter or append's conflict check whose filter would bind more than `maxBoundParameters`
now binds its values as one JSON array, so with `maxBoundParameters: 100`, as on a Durable Object, a filter of 120 tags, 250 ids or 60 payload
conditions, a record of many reducers and an append of hundreds of events checked against a context all run (they
failed with "too many SQL variables"). An `and` or `or` of more than 32 parts is grouped, so the store's own joins never
nest past the object's 100 levels. The exception: a payload `or` of more than about 95 conditions still nests too
deep on a Durable Object, since its SQL comes flat from `json-logic-effect` (#694). On Node, with the default
options, statements are unchanged.
