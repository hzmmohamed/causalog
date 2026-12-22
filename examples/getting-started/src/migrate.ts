// Step 7, without Alchemy: gate the deploy, then apply the store's schema once, from the deploying machine, before
// the server starts.
//
//   DATABASE_URL=postgres://… DEPLOYED_MANIFEST=deploy/manifest.json node src/migrate.ts
import { fileURLToPath } from "node:url"
import { NodeFileSystem } from "@effect/platform-node"
import { Config, Effect, FileSystem, Option, Schema } from "effect"
import { Deployment } from "causalog"
import { applyStoreSchema, postgresStoreSchema } from "@causalog/postgres"

import { Database, tableName } from "./database.ts"
import { Library } from "./model.ts"

/** A manifest as its file's text. */
const ManifestJson = Schema.fromJsonString(Deployment.Manifest)

/**
 * Checks the deploy with `Deployment.gate`, then brings the database to this build's layout; running it again
 * applies nothing. With `DEPLOYED_MANIFEST`, the registry must read what the manifest kept there describes (the last
 * deploy's), and the new manifest replaces it once the schema is applied.
 */
export const migrate = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const kept = yield* Config.option(Config.String("DEPLOYED_MANIFEST"))
	const path = Option.getOrUndefined(kept)
	const previous =
		path !== undefined && (yield* fs.exists(path))
			? yield* Schema.decodeUnknownEffect(ManifestJson)(yield* fs.readFileString(path))
			: undefined

	// Fails with `GateFailed`, naming each finding, before anything is written.
	yield* Deployment.gate(Library, previous === undefined ? {} : { previous })
	const applied = yield* applyStoreSchema({ tableName })

	if (path !== undefined) {
		const manifest = Deployment.manifest(Library, { store: postgresStoreSchema({ tableName }) })
		yield* fs.writeFileString(path, `${yield* Schema.encodeEffect(ManifestJson)(manifest)}\n`)
	}
	return applied
}).pipe(Effect.provide([Database, NodeFileSystem.layer]))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const applied = await Effect.runPromise(migrate)
	console.log(`store schema applied to ${applied.table}`)
}
