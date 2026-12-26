// The deploy gate of the SQLite server (`--template sqlite`): the server runs it when it starts, before the store
// opens the file and applies a newer schema to it. It is the Postgres template's `migrate.ts` gate: the registry must
// read what the manifest kept at `DEPLOYED_MANIFEST` describes (the last deploy's), and once the store has opened the
// file, this build's manifest replaces the kept one. The guide's page:
// https://hzmmohamed.github.io/causalog/guide/deploying
//
//   DATABASE_FILE=library.db DEPLOYED_MANIFEST=deploy/manifest.json node src/server.ts
import { dirname } from "node:path"
import { Config, Data, Effect, FileSystem, Option, Schema } from "effect"
import { Deployment } from "causalog"

import { tableName } from "./database.ts"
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
 * Checks the deploy with `Deployment.gate`, before anything opens the database file, and answers the path the
 * manifest is kept at. `DEPLOYED_MANIFEST` is required; with no file there, this is a first deploy and the gate has
 * no registry to compare with. The manifest's folder is made here, so a path that cannot be written fails before
 * the store opens the file.
 */
export const gate = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = Option.getOrUndefined(yield* Config.option(Config.String("DEPLOYED_MANIFEST")))
	if (path === undefined)
		return yield* new DeployUnconfigured({
			message:
				"DEPLOYED_MANIFEST is not set: set it to the path where the deploys keep their manifest (deploy/manifest.json, say). With no file there, this is a first deploy.",
		})
	const previous = yield* kept(fs, path)
	// Fails with `DeployRefused`, naming each finding, before the store opens the file.
	yield* Deployment.gate(Library, previous === undefined ? {} : { previous })
	yield* fs.makeDirectory(dirname(path), { recursive: true })
	return path
})

/**
 * Keeps this build's manifest at `path`, once the store has brought the file to its layout. The SQLite store
 * applies its layout itself when it opens the file, and has no schema description to record (Postgres's is
 * `postgresStoreSchema`): the manifest names the table, and its layout and hash are left empty. The gate reads only
 * the registry. It is written beside the kept one and renamed over it, so a start that stops midway leaves the last
 * manifest whole.
 */
export const keep = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const manifest = Deployment.manifest(Library, { store: { table: tableName, ddlHash: "", layout: 0, syncTable: false } })
		const next = `${path}.next`
		yield* fs.writeFileString(next, `${yield* Schema.encodeEffect(ManifestJson)(manifest)}\n`)
		yield* fs.rename(next, path)
	})
