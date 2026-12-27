/** What the last run deployed, kept beside the store (`data/<target>.manifest.json`): what the next stage's gate reads. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Registry, type Model } from "causalog"

type AnyModel = Model.Model

export interface Manifest {
	readonly stage: number
	readonly writtenAt: string
	readonly registry: { readonly description: Registry.RegistryDescription }
}

/** The manifest at `path`, if one was written. */
export const read = (path: string): Manifest | undefined =>
	existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Manifest) : undefined

/** Writes the manifest of `model`, deployed at `stage`, to `path`. */
export const write = (path: string, model: AnyModel, stage: number): Manifest => {
	const manifest: Manifest = { stage, writtenAt: new Date().toISOString(), registry: { description: Registry.describe(model.registry) } }
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
	return manifest
}

export const Manifest = { read, write }
