---
"causalog": patch
"@causalog/alchemy": minor
---

The AWS drain on the wake's queues (L06).

- **`CausalogAws.consumeWakes(model, { projectors, services, budget?, margin? })`** subscribes a Lambda function to
  the model's three wake queues: INTERACTIVE with no batching window, NEAR gathered for up to 2 seconds, ANALYTIC
  for up to a minute. Each batch builds `services` (the store and the projectors' client) and steps the declared
  projectors its signals name. There is no schedule: an idle model invokes nothing and queries nothing.
- **`CausalogAws.drain(model, { classes, budget?, projectors? })`** is one queue's handler: the Lambda SQS event in,
  the partial-batch response out, by the rules of `CausalogCloudflare.drain` (a message whose projectors were left
  behind is delivered again; a body that is not a signal is deleted, with one warning naming its id).
- **`CausalogAws.layerBudget({ margin? })`**: the `Budget` of one invocation, its remaining time less the margin
  (3 seconds unless given).
- **`CausalogAws.wakeQueues` declares a third queue**, `<Model>WakeANALYTIC` with its dead-letter queue, and
  `CausalogAws.wake` sends it every append's signal at once. The queues' visibility timeout is now six times a drain
  function's timeout of 60 seconds plus the batching window, as AWS advises (6 minutes, 6 minutes 2 seconds for NEAR,
  7 minutes for ANALYTIC; it was SQS's 30 seconds). A crashed batch waits up to that long before it is delivered
  again; a throttled one no longer counts towards the dead-letter queue. A
  deployed stack updates its two queues and adds the third on its next deploy.

`causalog`: `Wake.fromSinks`'s trailing send names every tag stored inside its window, each once; it named only
the last signal's, so a drain it woke could skip a projector of an earlier signal's tags until the next wake.
