---
"@causalog/alchemy": minor
---

`@causalog/alchemy/Aws`: the Postgres store on an AWS Lambda function and the wake as one SQS queue per class.
`CausalogAws.postgres(cluster, { registry, connect? })` binds an Aurora cluster, RDS instance or proxy through
`RDS.Connect` (by secret or by IAM token) and returns the store's Layer, built per execution with `live: false` and
`migrate: false`. `CausalogAws.wake(model, { interactiveTags, debounce? })` is the `Wake` over the model's queues,
which `CausalogAws.wakeQueues(model)` declares (INTERACTIVE and NEAR, each with a dead-letter queue).
`CausalogAws.fromSqs(event)` reads an SQS batch back as wake signals. `@alchemy.run/aws` is a new optional peer,
needed only by this entry; each entry's build now imports only the Alchemy modules it uses, so `./Cloudflare` no
longer needs `@alchemy.run/aws` (or the root `@alchemy.run/cloudflare`).
