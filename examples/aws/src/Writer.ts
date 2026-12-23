/**
 * The writer: a Lambda function that records a package's registration (`POST /?ref=…`) or a scan
 * (`POST /?package=…&at=…`) through the Postgres store's Layer (`CausalogAws.postgres`, over `RDS.Connect`), and
 * wakes the drains through the wake's queues (`CausalogAws.wake`). It reads no environment variable: the deploy
 * writes the bindings (the database's address and login, the queues), and grants the function exactly those.
 */
import * as AWS from "@alchemy.run/aws"
import { Duration, Effect, Layer, Schema as S, Scope } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { Actor, Commands } from "causalog"
import * as CausalogAws from "@causalog/alchemy/Aws"
import { Database } from "./Database.ts"
import { Id, interactiveTags, PackageRegistered, PackageScanned, Shipping, shipping, tableName } from "./Shipping.ts"

/** What one request records: a registration, or a scan when it names the package. */
const record = Effect.gen(function* () {
	const request = yield* HttpServerRequest.HttpServerRequest
	const params = new URL(request.url, "http://writer").searchParams
	const pkg = params.get("package")
	const result =
		pkg === null
			? yield* Commands.run(PackageRegistered, { ref: params.get("ref") ?? crypto.randomUUID() })
			: yield* Commands.run(PackageScanned, {
					package: yield* S.decodeUnknownEffect(Id("PackageRegistered"))(pkg),
					at: params.get("at") ?? "depot",
				})
	return yield* HttpServerResponse.json({ position: result.position, ids: result.ids })
}).pipe(Actor.provide(Actor.anonymous))

export default class Writer extends AWS.Lambda.Function<Writer>()(
	"Writer",
	{ main: import.meta.url, functionUrl: true, timeout: Duration.seconds(30) },
	Effect.gen(function* () {
		const { network, writer, events } = yield* Database
		// Construction: bind the cluster (its secret, the VPC attachment) and keep the store's Layer; the store
		// itself, and its pool, are built per execution. Its TLS is encrypted but unverified unless `tls: { ca }`
		// gives the RDS CA bundle to verify the cluster's certificate against.
		const store = yield* CausalogAws.postgres(events.cluster, {
			registry: shipping,
			tableName,
			connect: {
				secret: events.secret,
				database: "shipping",
				subnetIds: network.privateSubnetIds,
				securityGroupIds: [writer.groupId],
			},
		})
		// The wake is built once per instance, so its NEAR debounce window spans executions.
		const wake = yield* Layer.buildWithScope(
			CausalogAws.wake(Shipping, { interactiveTags }),
			yield* Scope.make()
		)
		return {
			fetch: record.pipe(
				Effect.provide(store),
				Effect.provideContext(wake),
				// The URL is public: the cause goes to the function's log, not to the caller.
				Effect.catch((error) =>
					Effect.logError("the writer could not record", error).pipe(
						Effect.andThen(HttpServerResponse.json({ error: "not recorded" }, { status: 500 }))
					)
				)
			),
		}
	}).pipe(
		Effect.provide(
			Layer.mergeAll(AWS.RDS.ConnectHttp, AWS.SQS.QueueSinkHttp.pipe(Layer.provideMerge(AWS.SQS.SendMessageBatchHttp)))
		)
	)
) {}
