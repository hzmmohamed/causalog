import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

/** The `name` the template's package.json carries until `create` replaces it. */
export const namePlaceholder = "graph-eventstore-app"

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
