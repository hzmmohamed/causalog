---
"@causalog/alchemy": minor
---

`CausalogCloudflare.drain(model, { classes, budget?, projectors? })`: a Queue consumer that steps the declared
projectors in a Worker. It is the `process` function `Cloudflare.Queues.consumeQueueMessages` takes, for a queue of
wake signals. Each batch is one run of the drain of `@causalog/projection-hosting` within `budget` (or the `Budget` in
context), over the projectors of `classes` that the batch's signals name, on the Worker's Postgres store
(`layerPostgres`'s Layer) and a `SqlClient` on the projectors' database. A message whose projectors reached the head
is acked; one the run left behind is retried; a body that is not a wake signal is acked with one warning that names
its id. `@causalog/projection-hosting` is now a dependency.
