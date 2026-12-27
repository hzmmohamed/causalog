/**
 * The shipping company's writer on AWS (`docs/architecture/alchemy-integration.md` §3.3): the model's gate, the
 * network and the Aurora cluster, the wake's queues (one per class, each with a dead-letter queue), and the writer
 * function over the Postgres store.
 *
 *   pnpm deploy    alchemy deploy, with the AWS credentials of the account
 *
 * `CausalogAws.wakeQueues` is called here, once: the writer's wake and a drain's event source (L06) declare the
 * same queues by their logical ids, and the stack's output names them.
 */
import * as AWS from "@alchemy.run/aws"
import * as Alchemy from "alchemy"
import { Effect, Layer } from "effect"
import * as Causalog from "@causalog/alchemy"
import * as CausalogAws from "@causalog/alchemy/Aws"
import { Database } from "./src/Database.ts"
import { Shipping } from "./src/Shipping.ts"
import Writer from "./src/Writer.ts"

export default Alchemy.Stack(
	"Shipping",
	{ providers: Layer.mergeAll(AWS.providers(), Causalog.providers()), state: Alchemy.localState() },
	Effect.gen(function* () {
		yield* Causalog.Gate("ShippingGate", { model: Shipping })
		const { events } = yield* Database
		const queues = yield* CausalogAws.wakeQueues(Shipping)
		const writer = yield* Writer
		return {
			url: writer.functionUrl,
			cluster: events.cluster.endpoint,
			secret: events.secret.secretArn,
			interactive: queues.INTERACTIVE.queueUrl,
			near: queues.NEAR.queueUrl,
		}
	})
)
