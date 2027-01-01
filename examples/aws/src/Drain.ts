/**
 * The drain: a Lambda function subscribed to the wake's three queues (`CausalogAws.consumeWakes`). Each batch builds
 * the store (`CausalogAws.layerPostgres`, over `RDS.Connect`) and the projectors' client on the same cluster, and
 * steps the declared projectors that its signals name, within the invocation's remaining time less a margin. There
 * is no schedule: an idle stack invokes nothing and sends the database no query. Its timeout is 60 seconds: the
 * queues' visibility timeouts are six times that plus the batching window, and AWS refuses a longer one above them.
 */
import * as AWS from "@alchemy.run/aws"
import { PgClient } from "@effect/sql-pg"
import { Duration, Effect, Layer, Redacted } from "effect"
import { Wake } from "causalog/store"
import * as CausalogAws from "@causalog/alchemy/Aws"
import { Database } from "./Database.ts"
import { projectors } from "./Scans.ts"
import { Shipping, shipping, tableName } from "./Shipping.ts"

export default class Drain extends AWS.Lambda.Function<Drain>()(
	"Drain",
	{ main: import.meta.url, timeout: Duration.seconds(60) },
	Effect.gen(function* () {
		const { network, writer, events } = yield* Database
		// The writer's security group: the database lets it in.
		const connect = {
			secret: events.secret,
			database: "shipping",
			subnetIds: network.privateSubnetIds,
			securityGroupIds: [writer.groupId],
		}
		const store = yield* CausalogAws.layerPostgres(shipping, events.cluster, { tableName, connect })
		// The projectors' client, on the same cluster, resolved per execution as the store's is.
		const login = yield* AWS.RDS.Connect(events.cluster, connect)
		const target = Layer.unwrap(
			Effect.map(login, (info) =>
				PgClient.layer({
					host: info.host,
					port: info.port,
					database: "shipping",
					...(info.username !== undefined ? { username: info.username } : {}),
					...(info.password !== undefined ? { password: Redacted.make(info.password) } : {}),
					ssl: info.ssl ? { rejectUnauthorized: false } : false,
				})
			)
		)
		// The drain appends nothing, so its store wakes no one.
		const services = Layer.merge(store.pipe(Layer.provide(Wake.layerNone)), target)
		yield* CausalogAws.consumeWakes(Shipping, { projectors, services })
		return {}
	}).pipe(Effect.provide(Layer.mergeAll(AWS.RDS.ConnectHttp, AWS.Lambda.QueueEventSource)))
) {}
