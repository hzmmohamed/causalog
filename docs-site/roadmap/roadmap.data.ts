// The roadmap page's issues, read at build time from the file `scripts/roadmap-data.ts` writes (run by
// `pnpm docs:build` and `pnpm docs:dev`). A build that skipped the script, or ran it with no token or network,
// gets `available: false`, and the page says its data is unavailable.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { defineLoader } from "vitepress"
import type { RoadmapData } from "../../scripts/roadmap-data.ts"

export type { RoadmapBuilding, RoadmapData, RoadmapIssue } from "../../scripts/roadmap-data.ts"

const file = join(import.meta.dirname, "issues.json")

declare const data: RoadmapData
export { data }

export default defineLoader({
	watch: ["./issues.json"],
	load: (): RoadmapData =>
		existsSync(file)
			? JSON.parse(readFileSync(file, "utf8"))
			: { available: false, fetchedAt: new Date(0).toISOString(), reason: "scripts/roadmap-data.ts did not run" },
})
