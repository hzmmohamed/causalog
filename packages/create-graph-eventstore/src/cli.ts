#!/usr/bin/env node
// `npm create graph-eventstore [folder]`: copies the getting-started guide's end state into the folder.
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { create, packageManager, TargetNotEmpty } from "./create.ts"

const usage = "usage: npm create graph-eventstore@latest <folder>"

const args = process.argv.slice(2)
if (args.includes("-h") || args.includes("--help")) {
	console.log(usage)
	process.exit(0)
}
const folder = args.find((arg) => !arg.startsWith("-"))
if (folder === undefined) {
	console.error(usage)
	process.exit(1)
}

const target = resolve(folder)
const template = fileURLToPath(new URL("./template", import.meta.url))
try {
	const name = create({ template, target })
	const pm = packageManager(process.env["npm_config_user_agent"])
	const run = pm === "npm" ? "npm run" : pm
	const cd = relative(process.cwd(), target) || "."
	console.log(`Created ${name} in ${target}.

Next:
  cd ${cd}
  ${pm} install
  ${pm} test            # the commands, the queries, the Api and Verify.model on the memory store
  ${run} typecheck

The guide explains every file: https://hzmmohamed.github.io/graph-eventstore/guide/`)
} catch (error) {
	if (!(error instanceof TargetNotEmpty)) throw error
	console.error(`${error.message}: choose a new or empty folder.`)
	process.exit(1)
}
