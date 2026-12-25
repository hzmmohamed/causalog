// Step 7, without Alchemy: gate the deploy, then apply the store's schema once, from the deploying machine, before
// the server starts.
//
//   DATABASE_URL=postgres://… DEPLOYED_MANIFEST=deploy/manifest.json node src/migrate.ts
import { fileURLToPath } from "node:url"
import { NodeFileSystem } from "@effect/platform-node"
import { Cause, Config, Data, Effect, Exit, FileSystem, Option, Schema } from "effect"
import { Deployment } from "causalog"
import { applyStoreSchema, postgresStoreSchema } from "@causalog/postgres"

import { Database, tableName } from "./database.ts"
import { Library } from "./model.ts"

/** The deploy cannot start: the setting is missing, or the kept manifest is not one this build reads. */
export class DeployUnconfigured extends Data.TaggedError("DeployUnconfigured")<{ readonly message: string }> {}

/** A manifest as its file's text. */
const ManifestJson = Schema.fromJsonString(Deployment.Manifest)

/** The manifest kept at `path`; none when the file is absent (a first deploy). */
const kept = (fs: FileSystem.FileSystem, path: string) =>
	Effect.gen(function* () {
		if (!(yield* fs.exists(path))) return undefined
		const text = yield* fs.readFileString(path)
		const version = Effect.try(() => (JSON.parse(text) as { readonly version?: unknown }).version).pipe(
			Effect.orElseSucceed(() => undefined)
		)
		const found = yield* version
		if (found !== 2)
			return yield* new DeployUnconfigured({
				message:
					found === undefined
						? `${path} is not a deployment manifest. Restore the last deploy's manifest there, or remove the file to deploy as a first deploy, with no registry check.`
						: `${path} holds a version ${String(found)} manifest, and this build reads version 2, which records the registry's description. Remove the file to deploy as a first deploy, with no registry check; this deploy then writes a version 2 manifest there.`,
			})
		return yield* Schema.decodeUnknownEffect(ManifestJson)(text).pipe(
			Effect.mapError((error) => new DeployUnconfigured({ message: `${path} is not a version 2 deployment manifest: ${error.message}` }))
		)
	})

/**
 * Checks the deploy with `Deployment.gate`, then brings the database to this build's layout; running it again
 * applies nothing. `DEPLOYED_MANIFEST` is required: the path where the deploys keep their manifest. The registry must
 * read what the manifest kept there describes (the last deploy's); with no file there, this is a first deploy and the
 * gate has no registry to compare with. Once the schema is applied, the new manifest replaces the kept one.
 */
export const migrate = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = Option.getOrUndefined(yield* Config.option(Config.String("DEPLOYED_MANIFEST")))
	if (path === undefined)
		return yield* new DeployUnconfigured({
			message:
				"DEPLOYED_MANIFEST is not set: set it to the path where the deploys keep their manifest (deploy/manifest.json, say). With no file there, this is a first deploy.",
		})
	const previous = yield* kept(fs, path)

	// Fails with `DeployRefused`, naming each finding, before anything is written.
	yield* Deployment.gate(Library, previous === undefined ? {} : { previous })
	const applied = yield* applyStoreSchema({ tableName })

	const manifest = Deployment.manifest(Library, { store: postgresStoreSchema({ tableName }) })
	yield* fs.writeFileString(path, `${yield* Schema.encodeEffect(ManifestJson)(manifest)}\n`)
	return applied
}).pipe(Effect.provide([Database, NodeFileSystem.layer]))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const exit = await Effect.runPromiseExit(migrate)
	if (Exit.isSuccess(exit)) console.log(`store schema applied to ${exit.value.table}`)
	else {
		const error = Cause.squash(exit.cause)
		console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error))
		process.exitCode = 1
	}
}
