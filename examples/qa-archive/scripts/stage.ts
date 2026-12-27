/**
 * Runs one stage locally, as a deploy would: the gate, the schema, the import up to the stage's cutoff, the
 * manifest. Prints the import's report.
 *
 *   node scripts/stage.ts --stage 1 --site data/coffee --store postgres [--cutoff 2017-12-31T23:59:59.999Z] [--fresh]
 *
 * Postgres reads `GES_PG_URL` (compose.yaml's: postgres://postgres:password@localhost:5416/ges).
 */
import { parseArgs } from "node:util"
import { Cause, Effect, Exit } from "effect"
import { runStage } from "../src/run/Run.ts"
import { STORES, type StoreName } from "../src/run/Stores.ts"

const { values } = parseArgs({
	options: {
		stage: { type: "string", default: "1" },
		site: { type: "string" },
		store: { type: "string", default: "postgres" },
		cutoff: { type: "string" },
		fresh: { type: "boolean", default: false },
	},
})
if (values.site === undefined || !STORES.includes(values.store as StoreName)) {
	console.error("usage: node scripts/stage.ts --stage <n> --site <dir> --store postgres|sqlite|memory [--cutoff <iso>] [--fresh]")
	process.exit(2)
}

const exit = await Effect.runPromiseExit(
	runStage({
		stage: Number(values.stage),
		site: values.site,
		store: values.store as StoreName,
		fresh: values.fresh,
		...(values.cutoff === undefined ? {} : { cutoff: values.cutoff }),
	})
)
if (Exit.isSuccess(exit)) {
	console.log(JSON.stringify(exit.value, null, 2))
} else {
	const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
	const error = failure?._tag === "Fail" ? failure.error : undefined
	if (error !== undefined && typeof error === "object" && "_tag" in error && error._tag === "RunRefused")
		console.error(`stage ${values.stage} refused by the gate:\n${(error as unknown as { described: ReadonlyArray<string> }).described.map((d) => `  - ${d}`).join("\n")}`)
	else console.error(Cause.pretty(exit.cause))
	process.exit(1)
}
