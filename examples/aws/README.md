# The shipping company on AWS

The AWS stack (`docs/architecture/alchemy-integration.md` §3.3): a writer Lambda function over the Postgres store on an
Aurora PostgreSQL cluster, the wake as one SQS queue per class, and a drain function on those queues that keeps a
projection of the scans, and a backfill function through which a deploy's `Causalog.Materialisation` fills it
(`runOn`), all from `@causalog/alchemy/Aws`. No `.ts` file here reads an environment variable: the deploy writes the bindings (the cluster's address and login secret, the queues) and grants each function exactly
those.

| File | What it is |
|---|---|
| `alchemy.run.ts` | the stack: the model's gate, the network and the cluster, the wake's queues (`CausalogAws.wakeQueues`, called once here) and their six alarms (`CausalogAws.alarms`), the writer, the drain |
| `src/Shipping.ts` | the model: a package registered, then scanned; a scan is INTERACTIVE |
| `src/Database.ts` | the VPC, the security groups and the Aurora cluster, yielded by the stack and the writer alike |
| `src/Writer.ts` | the writer function: `CausalogAws.layerPostgres` per execution, `CausalogAws.wake` once per instance |
| `src/Scans.ts` | the drain's projector: each scan as a row of `shipping_read.scans`, INTERACTIVE |
| `src/Drain.ts` | the drain function: `CausalogAws.consumeWakes` on the three queues, the store and the projectors' client per batch; a 60-second timeout |
| `src/Backfill.ts` | the backfill function: `CausalogAws.serveBackfill`, inside the VPC, answers the slices of a deploy's `Causalog.Materialisation` with `runOn`; a 5-minute timeout |
| `src/schema.ts` | the store's schema and the projector's tables, applied by hand until the stack applies them inside the VPC (todo L07), with the cluster's secret and, to verify TLS, the RDS CA bundle |

The package's tests prove the Layers and the drain with stand-in bindings over a local Postgres
(`packages/alchemy/src/test/Aws*.test.ts`); a run in an AWS account is the check below.

## The store's TLS

The writer's store connects to Aurora over TLS. By default the connection is encrypted but the cluster's certificate
is not verified, which is what `RDS.Connect`'s own `sslmode=no-verify` means: it keeps out an eavesdropper inside the
VPC, not an impersonated server. To verify the certificate, give `CausalogAws.layerPostgres` the RDS CA bundle:

```text
CausalogAws.layerPostgres(registry, events.cluster, { tableName, connect, tls: { ca: rdsBundlePem } })
```

The bundle is `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem` (or the region's). `src/schema.ts`
takes the same choice: no bundle, no verification; a bundle file as its third argument, verified.

## Running it in an AWS account

**Before you deploy:** the stack is billed while it is up (one NAT gateway and the Aurora cluster), and the writer's
function URL is public: anyone with it can append until you destroy the stack.

With the account's credentials in the shell (`aws sts get-caller-identity` answers), from this directory:

```sh
pnpm exec alchemy deploy --stage <stage>
```

The deploy prints the stack's outputs. Set them in the shell (bash):

```sh
URL=<url>; CLUSTER=<cluster>; SECRET=<secret>
```

Apply the store's schema once, from a host in the VPC: AWS CloudShell, "Create VPC environment", on one of the
network's private subnets with the writer's security group. CloudShell needs Node 22.18 or later (check
`node --version`; otherwise install one, with `nvm` for instance) and the repository built:

```sh
git clone https://github.com/hzmmohamed/causalog && cd causalog
corepack enable && pnpm install && pnpm build
cd examples/aws
aws secretsmanager get-secret-value --secret-id "$SECRET" --query SecretString --output text > secret.json
curl -sO https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
node src/schema.ts "$CLUSTER" secret.json global-bundle.pem    # verified; leave the bundle out to skip verification
rm secret.json
```

The login is read from the secret's JSON, so its password needs no encoding. Then, from any shell with the outputs
set, append through the writer:

```sh
curl -X POST "$URL?ref=PKG-1"                               # a registration: NEAR
curl -X POST "$URL?package=<id from the answer>&at=depot"   # a scan: INTERACTIVE
```

Each answer carries the append's position. The drain consumes the queues, so they stay empty; within about a second
of the scan, its row is in the projection. From the CloudShell above, with the secret's username, and its password
when asked:

```sh
psql "host=$CLUSTER dbname=shipping user=<username> sslmode=require" -c "SELECT * FROM shipping_read.scans"
```

`pnpm exec alchemy destroy --stage <stage>` removes the stack.
