/**
 * The company's 0.1 stack (`docs/architecture/alchemy-integration.md` §3.4, DEP01): the model's gate, the store's
 * schema, and one Worker over the Postgres store, reached through Hyperdrive.
 *
 *   pnpm dev       alchemy dev: workerd, and compose.yaml's Postgres 16 behind the emulated Hyperdrive
 *   GES_DATABASE_URL=<neon> alchemy deploy --stage <stage>    what .github/workflows/deploy-smoke.yml runs
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Effect, Layer, Redacted } from "effect"
import * as Causalog from "@causalog/alchemy"
import Api from "./src/Api.ts"
import { Company, tableName } from "./src/Company.ts"
import { databaseUrl, devUrl } from "./src/Db.ts"

export default Alchemy.Stack(
	"Company",
	{ providers: Layer.mergeAll(Cloudflare.providers(), Causalog.providers()), state: Alchemy.localState() },
	Effect.gen(function* () {
		// The gate (the core's `Deployment.check`: here the registry's evolution against the last deploy's) passes
		// before the schema is applied over the migration connection, from the deploying machine; a refused deploy
		// fails with `Deployment.DeployRefused`. The Worker's store (`Postgres.layerServerless`) then runs no DDL.
		const gate = yield* Causalog.Gate("CompanyGate", { model: Company })
		yield* Causalog.StoreSchema("events", {
			model: Company,
			url: Redacted.make(databaseUrl ?? devUrl),
			devUrl: Redacted.make(devUrl),
			store: { tableName },
			gate,
		})
		const api = yield* Api
		return { url: api.url.as<string>() }
	})
)
