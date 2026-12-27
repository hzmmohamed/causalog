/**
 * The archive's stack: the model's gate, the store's schema, and one Worker over the Postgres store, reached
 * through Hyperdrive.
 *
 *   pnpm dev                                                       alchemy dev: workerd over compose.yaml's Postgres 16
 *   GES_DATABASE_URL=<neon> QA_STAGE=1 pnpm exec alchemy deploy --stage <you>
 *
 * `QA_STAGE` picks the stage (1 by default); the gate refuses a stage whose registry can't read what the deployed
 * one wrote.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Effect, Layer, Redacted } from "effect"
import * as Causalog from "@causalog/alchemy"
import { modelAt } from "./src/model.ts"
import { TABLE } from "./src/run/Stores.ts"
import { databaseUrl, devUrl } from "./src/worker/Db.ts"
import Site from "./src/worker/Worker.ts"

const stage = Number(process.env["QA_STAGE"] ?? "1")

export default Alchemy.Stack(
	"QaArchive",
	{ providers: Layer.mergeAll(Cloudflare.providers(), Causalog.providers()), state: Alchemy.localState() },
	Effect.gen(function* () {
		const model = modelAt(stage)
		const gate = yield* Causalog.Gate("QaArchiveGate", { model })
		yield* Causalog.StoreSchema("events", {
			model,
			url: Redacted.make(databaseUrl ?? devUrl),
			devUrl: Redacted.make(devUrl),
			store: { tableName: TABLE },
			gate,
		})
		const site = yield* Site
		return { url: site.url.as<string>() }
	})
)
