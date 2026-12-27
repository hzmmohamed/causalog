// The root entry's resources and the Postgres Layers' options at the type level (#534): `Causalog.Gate` and
// `Causalog.StoreSchema` are each a value and the resource's type, so a provider is a Layer of
// `Provider.Provider<Causalog.Gate>`; the gate's options hold its model; the Layers take the registry first, so their
// options hold no registry, `live` or `migrate`, and may be left out.
import { expectTypeOf } from "vitest"

import type { Layer } from "effect"
import type { Model } from "causalog"
import type { SealedEventRegistry } from "causalog/store"

import * as Causalog from "../index.js"
import * as CausalogAws from "../Aws.js"
import * as CausalogCloudflare from "../Cloudflare.js"
import type { Hyperdrive, Provider, RDS, Resource } from "../internal/alchemy.js"

// The resources: a value and a type under one name, beside its provider.
expectTypeOf<Causalog.Gate>().toEqualTypeOf<Resource<"Causalog.Gate", Causalog.GateProps, Causalog.GateAttributes>>()
expectTypeOf<Causalog.StoreSchema>().toEqualTypeOf<
	Resource<"Causalog.StoreSchema", Causalog.StoreSchemaProps, Causalog.StoreSchemaAttributes>
>()
expectTypeOf(Causalog.GateProvider).returns.toEqualTypeOf<Layer.Layer<Provider.Provider<Causalog.Gate>>>()
expectTypeOf(Causalog.StoreSchemaProvider).returns.toEqualTypeOf<Layer.Layer<Provider.Provider<Causalog.StoreSchema>>>()

// The gate's options hold its model; its id comes first.
expectTypeOf<Causalog.GateOptions["model"]>().toEqualTypeOf<Model.Model>()
expectTypeOf<Parameters<typeof Causalog.Gate>[0]>().toEqualTypeOf<string>()
// @ts-expect-error: a gate needs its model
void Causalog.Gate("CompanyGate", {})

// The Postgres Layers' options: no registry (the first argument), and neither `live` nor `migrate`.
type Removed = "registry" | "live" | "migrate"
expectTypeOf<Extract<keyof CausalogCloudflare.WorkerPostgresOptions, Removed>>().toBeNever()
expectTypeOf<Extract<keyof CausalogAws.AwsPostgresOptions, Removed>>().toBeNever()

// The registry first, and the options optional.
declare const registry: SealedEventRegistry
declare const connection: Hyperdrive.Connection
declare const cluster: RDS.ConnectResource
expectTypeOf<Parameters<typeof CausalogCloudflare.layerPostgres>[0]>().toEqualTypeOf<SealedEventRegistry>()
expectTypeOf<Parameters<typeof CausalogAws.layerPostgres>[0]>().toEqualTypeOf<SealedEventRegistry>()
expectTypeOf(CausalogCloudflare.layerPostgres).toBeCallableWith(registry, connection)
expectTypeOf(CausalogAws.layerPostgres).toBeCallableWith(registry, cluster)
expectTypeOf(CausalogCloudflare.layerPostgres).toBeCallableWith(registry, connection, { tableName: "events" })
expectTypeOf(CausalogAws.layerPostgres).toBeCallableWith(registry, cluster, { tableName: "events" })
