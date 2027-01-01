/**
 * `@causalog/alchemy`: the deploy-time constructs of causalog
 * (`docs/architecture/alchemy-integration.md` §3.2), imported as `Causalog`:
 *
 *     import * as Causalog from "@causalog/alchemy"
 *
 *     Alchemy.Stack("Company", { providers: Layer.mergeAll(…, Causalog.providers()), state }, Effect.gen(function* () {
 *       const gate = yield* Causalog.Gate("CompanyGate", { model: Company, lock: "./Company.lock.json" })
 *       yield* Causalog.StoreSchema("events", { model: Company, url: databaseUrl, gate })
 *     }))
 *
 * The resources: `StoreSchema`, `Gate` and `Materialisation`, each a value (its constructor, which takes the logical id) and a type
 * (the resource), beside its provider. The gate's checks are the core's `Deployment.check`, and a refused deploy
 * fails with the core's `Deployment.DeployRefused`. Alchemy is reached only through `./internal/alchemy.ts` (DR-09).
 *
 * @module
 */
import { Layer } from "effect"

import { GateProvider } from "./Gate.js"
import { MaterialisationProvider } from "./Materialisation.js"
import { StoreSchemaProvider } from "./StoreSchema.js"

export {
	StoreSchema,
	StoreSchemaProvider,
	type ConnectionString,
	type StoreSchemaAttributes,
	type StoreSchemaOptions,
	type StoreSchemaProps,
} from "./StoreSchema.js"
export {
	Gate,
	GateProvider,
	type GateAttributes,
	type GateOptions,
	type GateProps,
} from "./Gate.js"
export {
	Materialisation,
	MaterialisationIncomplete,
	MaterialisationProvider,
	type BackfillAnswer,
	type BackfillSlice,
	type MaterialisationAttributes,
	type MaterialisationOptions,
	type MaterialisationProps,
	type MaterialisationRunOn,
	type MaterialisedProjector,
} from "./Materialisation.js"

/**
 * The providers of every construct here; merge them into the stack's `providers`.
 *
 * **Example** (Giving a stack the providers of the gate and the store schema)
 *
 * ```ts
 * import * as Causalog from "@causalog/alchemy"
 *
 * // The gate's, the store schema's and the materialisations' providers, for the stack's `providers`, merged with the cloud's own:
 * // `Alchemy.Stack("Library", { providers: Layer.mergeAll(Cloudflare.providers(), providers), state }, resources)`.
 * export const providers = Causalog.providers()
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const providers = () => Layer.mergeAll(StoreSchemaProvider(), GateProvider(), MaterialisationProvider())
