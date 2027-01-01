/**
 * The backfill: a Lambda function inside the VPC that answers the slices of `Causalog.Materialisation`'s `runOn`
 * (`CausalogAws.serveBackfill`). The deploying machine cannot reach the cluster in its private subnets, so a deploy
 * that fills the scans' table asks this function for one slice at a time, each within `runOn.slice`; each slice
 * builds the store and the projectors' client as the drain's batches do. Its timeout is 5 minutes: give the deploy's
 * `runOn.slice` a few seconds less.
 */
import * as AWS from "@alchemy.run/aws"
import { PgClient } from "@effect/sql-pg"
import { Duration, Effect, Layer, Redacted } from "effect"
import { Wake } from "causalog/store"
import * as CausalogAws from "@causalog/alchemy/Aws"
import { Database } from "./Database.ts"
import { projectors } from "./Scans.ts"
import { Shipping, shipping, tableName } from "./Shipping.ts"

export default class Backfill extends AWS.Lambda.Function<Backfill>()(
	"Backfill",
	{ main: import.meta.url, timeout: Duration.minutes(5) },
	Effect.gen(function* () {
		const { network, writer, events } = yield* Database
		const connect = {
			secret: events.secret,
			database: "shipping",
			subnetIds: network.privateSubnetIds,
			securityGroupIds: [writer.groupId],
		}
		const store = yield* CausalogAws.layerPostgres(shipping, events.cluster, { tableName, connect })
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
		// A fill appends nothing, so its store wakes no one.
		const services = Layer.merge(store.pipe(Layer.provide(Wake.layerNone)), target)
		// The warm tables' schema (the model keeps none warm yet) and the declared projectors a deploy may fill.
		yield* CausalogAws.serveBackfill(Shipping, { schema: "shipping_warm", projectors, services })
		return {}
	}).pipe(Effect.provide(AWS.RDS.ConnectHttp))
) {}
