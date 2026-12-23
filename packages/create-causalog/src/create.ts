import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

/** The `name` the template's package.json carries until `create` replaces it. */
export const namePlaceholder = "causalog-app"

/** The stores a template serves on (`--template`); the first is the default, the guide's end state. */
export const stores = ["postgres", "memory", "sqlite"] as const

export type Store = (typeof stores)[number]

/** Which template to write: the store the server runs on, and whether to start from the empty model. */
export interface TemplateOptions {
	/** The store `src/server.ts` serves on (default `postgres`, the guide's). */
	readonly store?: Store
	/** One domain, one event, one command, one query and one test, on the memory store, instead of the guide's library. */
	readonly empty?: boolean
}

/** The template `options` name: a store, or `empty`. Throws on a store that is not one, and on `empty` with a store other than memory. */
export const templateName = (options: TemplateOptions): Store | "empty" => {
	const store = options.store ?? "postgres"
	if (!stores.includes(store)) throw new Error(`no store ${String(store)}: the stores are ${stores.join(", ")}`)
	if (options.empty === true) {
		if (options.store !== undefined && options.store !== "memory")
			throw new Error(`--empty runs on the memory store, not on ${store}: leave out --template, or start from --template ${store}`)
		return "empty"
	}
	return store
}

/** What the creator's arguments ask for: help, or a folder and its template; or why they cannot be read. */
export type Parsed =
	| { readonly _tag: "Help" }
	| { readonly _tag: "Create"; readonly folder: string; readonly template: Store | "empty" }
	| { readonly _tag: "Refused"; readonly message: string }

/**
 * Reads the creator's arguments (after the program's name): one folder, `--template <store>` (or
 * `--template=<store>`) and `--empty`, in any order. A bare `--` is skipped, as `pnpm dlx` and `npm exec` pass it
 * through from `create-causalog app -- --template memory`. An unknown option, a second folder, `--template` with no
 * store, and `--empty` with a store other than memory are refused.
 */
export const parseArgs = (args: ReadonlyArray<string>): Parsed => {
	if (args.includes("-h") || args.includes("--help")) return { _tag: "Help" }
	const refused = (message: string): Parsed => ({ _tag: "Refused", message })
	let folder: string | undefined
	let store: string | undefined
	let empty = false
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!
		if (arg === "--") continue
		if (arg === "--empty") empty = true
		else if (arg === "--template") {
			store = args[++i]
			if (store === undefined || store.startsWith("-")) return refused("--template needs a store")
		} else if (arg.startsWith("--template=")) store = arg.slice("--template=".length)
		else if (arg.startsWith("-")) return refused(`unknown option ${arg}`)
		else if (folder === undefined) folder = arg
		else return refused(`one folder, not ${folder} and ${arg}`)
	}
	if (folder === undefined) return refused("no folder given")
	try {
		return { _tag: "Create", folder, template: templateName({ ...(store === undefined ? {} : { store: store as Store }), empty }) }
	} catch (error) {
		return refused(error instanceof Error ? error.message : String(error))
	}
}

/** The folder, beside the creator's `cli.js`, that holds a template: `template` for the default, `template-<name>` for the others. */
export const templateDir = (name: Store | "empty"): string => (name === "postgres" ? "template" : `template-${name}`)

/** Files stored under another name: npm leaves `.gitignore` out of a tarball. */
const renamed: ReadonlyArray<readonly [string, string]> = [["gitignore", ".gitignore"]]

/** A valid npm package name from a folder name: lower case, the characters npm allows, never empty. */
export const packageName = (dir: string): string => {
	const name = basename(dir)
		.toLowerCase()
		.replace(/[^a-z0-9._~-]+/g, "-")
		.replace(/^[._-]+|-+$/g, "")
	return name === "" ? namePlaceholder : name
}

export class TargetNotEmpty extends Error {
	readonly target: string
	constructor(target: string) {
		super(`${target} exists and is not empty`)
		this.target = target
	}
}

/**
 * Copies `template` into `target` (which must not exist or be empty) and names the package after the folder.
 * Returns the package name.
 */
export const create = (options: { readonly template: string; readonly target: string; readonly name?: string }): string => {
	const { template, target } = options
	if (existsSync(target) && readdirSync(target).length > 0) throw new TargetNotEmpty(target)
	cpSync(template, target, { recursive: true })
	for (const [from, to] of renamed) if (existsSync(join(target, from))) renameSync(join(target, from), join(target, to))
	const name = options.name ?? packageName(target)
	const manifestPath = join(target, "package.json")
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
	writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, name }, null, "\t")}\n`)
	const readme = join(target, "README.md")
	if (existsSync(readme)) writeFileSync(readme, readFileSync(readme, "utf8").replaceAll(namePlaceholder, name))
	return name
}

/** The package manager that ran the creator (`npm create`, `pnpm create`, `yarn create`, `bun create`), from its user agent. */
export const packageManager = (userAgent: string | undefined): "npm" | "pnpm" | "yarn" | "bun" => {
	const name = userAgent?.split("/")[0]
	return name === "pnpm" || name === "yarn" || name === "bun" ? name : "npm"
}
