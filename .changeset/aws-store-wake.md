---
"@causalog/alchemy": minor
---

`@causalog/alchemy/Aws`: the Postgres store on an AWS Lambda function and the wake as one SQS queue per class.
`CausalogAws.postgres(cluster, { registry, connect? })` binds an Aurora cluster, RDS instance or proxy through
`RDS.Connect` (by secret or by IAM token) and returns the store's Layer, built per execution with `live: false` and
`migrate: false`. `CausalogAws.wake(model, { interactiveTags, debounce? })` is the `Wake` over the model's queues,
which `CausalogAws.wakeQueues(model)` declares (INTERACTIVE and NEAR, each with a dead-letter queue).
`CausalogAws.fromSqs(event)` reads an SQS batch back as wake signals. The store's TLS is encrypted without verifying
the server's certificate unless `tls: { ca }` gives the bundle to verify it against (the RDS one).

`@alchemy.run/aws` is a new optional peer. Each entry's build now imports only the Alchemy modules it uses: the root
entry no longer requires `@alchemy.run/cloudflare`, and each optional peer is needed only by its own entry.
