# The shipping company's writer on AWS

The writer side of the AWS stack (`docs/architecture/alchemy-integration.md` §3.3): a Lambda function over the
Postgres store on an Aurora PostgreSQL cluster, and the wake as one SQS queue per class, all from
`@causalog/alchemy/Aws`. No `.ts` file here reads an environment variable: the deploy writes the bindings (the
cluster's address and login secret, the queues) and grants the function exactly those.

| File | What it is |
|---|---|
| `alchemy.run.ts` | the stack: the model's gate, the network and the cluster, the wake's queues (`CausalogAws.wakeQueues`, called once here), the writer |
| `src/Shipping.ts` | the model: a package registered, then scanned; a scan is INTERACTIVE |
| `src/Database.ts` | the VPC, the security groups and the Aurora cluster, yielded by the stack and the writer alike |
| `src/Writer.ts` | the function: `CausalogAws.postgres` per execution, `CausalogAws.wake` once per instance |
| `src/schema.ts` | the store's schema, applied by hand until the stack applies it inside the VPC (todo L07) |

The drain that consumes the queues is todo L06. The package's tests prove the Layers with stand-in bindings over a
local Postgres (`packages/alchemy/src/test/Aws*.test.ts`); a run in an AWS account is the check below.

## Running it in an AWS account

With the account's credentials in the shell (`aws sts get-caller-identity` answers), from this directory:

```sh
pnpm exec alchemy deploy --stage <stage>     # outputs url, cluster, interactive, near
```

Apply the store's schema once, from a host in the VPC (AWS CloudShell, "Create VPC environment", on one of the
network's private subnets with the writer's security group), with the login from the cluster's secret
(`aws secretsmanager get-secret-value`):

```sh
node src/schema.ts 'postgres://<user>:<password>@<cluster>:5432/shipping?sslmode=require'
```

Then append through the function, and read the queues:

```sh
curl -X POST "$URL?ref=PKG-1"                               # a registration: NEAR
curl -X POST "$URL?package=<id from the answer>&at=depot"   # a scan: INTERACTIVE
aws sqs receive-message --queue-url "$NEAR"
aws sqs receive-message --queue-url "$INTERACTIVE"
```

Each answer carries the append's position; each queue holds one message, the JSON of a `Wake.Signal` with that
position and its tag. `pnpm exec alchemy destroy --stage <stage>` removes the stack.
