#!/usr/bin/env node
// `npm create causalog [folder]`: copies the getting-started guide's end state into the folder, on the store
// `--template` names (postgres, the guide's, by default), or the empty model with `--empty`.
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { create, packageManager, stores, TargetNotEmpty, templateDir, templateName, type Store } from "./create.ts"

const usage = `usage: npm create causalog@latest <folder> [-- --template ${stores.join("|")}] [--empty]

  --template <store>  the store the server runs on: ${stores.join(", ")} (default postgres, the guide's)
  --empty             one domain, one event, one command, one query and one test, on the memory store`

const fail = (message: string): never => {
	console.error(`${message}\n\n${usage}`)
	process.exit(1)
}

const args = process.argv.slice(2)
if (args.includes("-h") || args.includes("--help")) {
	console.log(usage)
	process.exit(0)
}

let folder: string | undefined
let store: string | undefined
let empty = false
for (let i = 0; i < args.length; i++) {
	const arg = args[i]!
	if (arg === "--empty") empty = true
	else if (arg === "--template") {
		store = args[++i]
		if (store === undefined || store.startsWith("-")) fail("--template needs a store")
	} else if (arg.startsWith("--template=")) store = arg.slice("--template=".length)
	else if (arg.startsWith("-")) fail(`unknown option ${arg}`)
	else if (folder === undefined) folder = arg
	else fail(`one folder, not ${folder} and ${arg}`)
}
if (folder === undefined) fail("no folder given")

let name: ReturnType<typeof templateName> = "postgres"
try {
	name = templateName({ ...(store === undefined ? {} : { store: store as Store }), empty })
} catch (error) {
	fail(error instanceof Error ? error.message : String(error))
}

const target = resolve(folder!)
const template = fileURLToPath(new URL(`./${templateDir(name)}`, import.meta.url))
try {
	const created = create({ template, target })
	const pm = packageManager(process.env["npm_config_user_agent"])
	const run = pm === "npm" ? "npm run" : pm
	const cd = relative(process.cwd(), target) || "."
	const what =
		name === "empty"
			? "the command, the query, the Api and Verify.model on the memory store"
			: "the commands, the queries, the Api and Verify.model on the memory store"
	console.log(`Created ${created} in ${target}${name === "postgres" ? "" : ` (${name === "empty" ? "--empty" : `--template ${name}`})`}.

Next:
  cd ${cd}
  ${pm} install
  ${pm} test            # ${what}
  ${run} typecheck

The guide explains every file: https://hzmmohamed.github.io/causalog/guide/`)
} catch (error) {
	if (!(error instanceof TargetNotEmpty)) throw error
	console.error(`${error.message}: choose a new or empty folder.`)
	process.exit(1)
}
