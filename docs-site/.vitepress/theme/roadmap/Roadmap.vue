<script setup lang="ts">
// The roadmap page (design/factory-map/decision.md, picks 1B and 2A): one card per area with its abilities, and the
// issues closed each week by kind. Its issues come from GitHub at build time (scripts/roadmap-data.ts), so the page
// is as fresh as the last build of main.
import { computed, onMounted, ref } from "vue"
import { areas, waiting, type AbilityLine, type Area } from "../../../roadmap/abilities.ts"
import { data, type RoadmapIssue } from "../../../roadmap/roadmap.data.ts"

const repoUrl = "https://github.com/hzmmohamed/causalog"
const issueUrl = (n: number) => `${repoUrl}/issues/${n}`
const pullUrl = (n: number) => `${repoUrl}/pull/${n}`

const available = data.available
const byNumber = new Map<number, RoadmapIssue>(data.available ? data.issues.map((i) => [i.number, i]) : [])
const buildingBy = new Map<number, number>(data.available ? data.building.map((b) => [b.issue, b.pr]) : [])

type State = "done" | "building" | "todo"

const issueState = (n: number): State =>
	byNumber.get(n)?.state === "CLOSED" ? "done" : buildingBy.has(n) ? "building" : "todo"

const lineState = (line: AbilityLine): State => {
	if (line.done === true) return "done"
	if (!available || line.issues.length === 0) return "todo"
	const states = line.issues.map(issueState)
	if (states.every((s) => s === "done")) return "done"
	return states.includes("building") ? "building" : "todo"
}

/** "3 of 8" when some, not all, of a line's issues are closed. */
const lineCount = (line: AbilityLine): string | undefined => {
	if (!available || line.done === true || line.issues.length < 2) return undefined
	const closed = line.issues.filter((n) => issueState(n) === "done").length
	return closed > 0 && closed < line.issues.length ? `${closed} of ${line.issues.length}` : undefined
}

const kindNames: Record<string, string> = {
	ability: "New ability",
	polish: "API polish",
	perf: "Speed and size",
	tooling: "Factory tooling",
	docs: "Docs",
}
const kindOf = (i: RoadmapIssue | undefined): string | undefined =>
	i?.labels.find((l) => l.startsWith("kind:"))?.slice("kind:".length)

const stateText: Record<State, string> = { done: "Done", building: "Building", todo: "Not started" }

interface CardView {
	readonly area: Area
	readonly lines: ReadonlyArray<{ readonly line: AbilityLine; readonly state: State; readonly count?: string }>
	readonly done: number
	readonly building: number
	readonly closedInArea: number
	readonly allInArea: number
}

const cards = computed<ReadonlyArray<CardView>>(() =>
	areas.map((area) => {
		const lines = area.lines.map((line) => ({ line, state: lineState(line), count: lineCount(line) }))
		const inArea = data.available ? data.issues.filter((i) => i.labels.includes(`area:${area.key}`)) : []
		return {
			area,
			lines,
			done: lines.filter((l) => l.state === "done").length,
			building: lines.filter((l) => l.state === "building").length,
			closedInArea: inArea.filter((i) => i.state === "CLOSED").length,
			allInArea: inArea.length,
		}
	})
)

// The open area is the page's hash (`/roadmap#identity`), so a link can open one.
const open = ref<string>()
const toggle = (key: string) => {
	open.value = open.value === key ? undefined : key
	history.replaceState(history.state, "", open.value === undefined ? location.pathname : `#${open.value}`)
}
onMounted(() => {
	const key = decodeURIComponent(location.hash.slice(1))
	if (areas.some((a) => a.key === key)) open.value = key
})

const building = computed(() =>
	data.available
		? data.building
				.filter((b, index, all) => all.findIndex((x) => x.issue === b.issue) === index)
				.map((b) => ({ ...b, issue: byNumber.get(b.issue)! }))
				.filter((b) => b.issue !== undefined)
				.map((b) => ({ ...b, text: lineOf.get(b.issue.number) ?? plainTitle(b.issue.title) }))
		: []
)

/** The ability line an issue belongs to, for the "Building now" chips. */
const lineOf = new Map<number, string>(areas.flatMap((a) => a.lines.flatMap((l) => l.issues.map((n) => [n, l.text] as const))))
/** An issue's title without its plan code ("T15 · ") or the finding ids at its end ("(RG-2, TE-4)"). */
const plainTitle = (title: string) => title.replace(/^[^·]{1,16} · /, "").replace(/\s*\([A-Z]{1,3}-?\d[^)]*\)\s*$/, "")

const showWaiting = computed(() => data.available && waiting.issues.some((n) => byNumber.get(n)?.state === "OPEN"))

// Dates in UTC, so the server render and the browser agree.
const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
const updated = computed(() => {
	if (!data.available) return undefined
	const at = new Date(data.fetchedAt)
	const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })
	return `${day(at)}, ${time} UTC`
})

const kinds = ["ability", "polish", "perf", "tooling", "docs"] as const
const kindColour: Record<(typeof kinds)[number], string> = {
	ability: "var(--vp-c-success-1)",
	polish: "var(--vp-c-brand-1)",
	perf: "var(--vp-c-warning-1)",
	tooling: "var(--vp-c-text-3)",
	docs: "var(--vp-c-danger-1)",
}

/** Up to the last eight weeks, each seven days ending on the day the data was fetched, oldest first. */
const weeks = computed(() => {
	if (!data.available) return []
	const dayMs = 86_400_000
	const end = new Date(data.fetchedAt)
	const lastDay = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate())
	const closed = data.issues.filter((i) => i.closedAt !== null && i.stateReason !== "NOT_PLANNED")
	const rows = Array.from({ length: 8 }, (_, w) => {
		const from = lastDay - (7 - w) * 7 * dayMs - 6 * dayMs
		const to = from + 7 * dayMs
		const inWeek = closed.filter((i) => {
			const t = Date.parse(i.closedAt!)
			return t >= from && t < to
		})
		const counts = kinds.map((k) => inWeek.filter((i) => kindOf(i) === k).length)
		const first = new Date(from)
		const last = new Date(to - dayMs)
		const label =
			first.getUTCMonth() === last.getUTCMonth()
				? `${first.getUTCDate()}–${day(last)}`
				: `${day(first)} – ${day(last)}`
		return { label, total: inWeek.length, counts }
	})
	// Weeks before the first one that closed anything are left out, so a young history shows no empty rows.
	const firstBusy = rows.findIndex((r) => r.total > 0)
	const shown = firstBusy === -1 ? [] : rows.slice(firstBusy)
	const max = Math.max(1, ...shown.map((r) => r.total))
	return shown.map((r) => ({ ...r, max }))
})
</script>

<template>
	<div class="roadmap">
		<header class="rm-head">
			<h1>What can causalog do today?</h1>
			<span v-if="updated" class="rm-muted">Updated {{ updated }}</span>
		</header>
		<p class="rm-lede">
			Each area below asks a question a user of the library would ask, and answers it one ability at a time. The
			lines come from the project's issues on <a :href="repoUrl">GitHub</a>; open an area to see them. The page is
			rebuilt after every merge to <code>main</code>.
		</p>

		<div v-if="!available" class="custom-block warning rm-block">
			<p>
				<b>Issue data is unavailable in this build.</b> It is fetched from GitHub when the site is built, and this build
				had no token or no network. Abilities that shipped before the issues existed still show as done.
			</p>
		</div>

		<div v-if="building.length > 0" class="rm-building">
			<span class="rm-eyebrow">Building now</span>
			<a v-for="b in building" :key="b.issue.number" class="rm-chip" :href="pullUrl(b.pr)">
				<span class="rm-dot building"></span>{{ b.text }}
				<span class="rm-faint">· {{ kindNames[kindOf(b.issue) ?? ""] ?? "Work" }} · #{{ b.issue.number }}</span>
			</a>
		</div>

		<div v-if="showWaiting" class="custom-block warning rm-block">
			<p><b>{{ waiting.title }}</b> {{ waiting.text }}</p>
		</div>

		<div class="rm-cards">
			<section v-for="c in cards" :id="c.area.key" :key="c.area.key" class="rm-card" :class="{ open: open === c.area.key }">
				<button
					type="button"
					class="rm-card-head"
					:aria-expanded="open === c.area.key"
					:aria-controls="`rm-${c.area.key}`"
					@click="toggle(c.area.key)"
				>
					<span class="rm-card-title">{{ c.area.title }}</span>
					<span class="rm-muted rm-small">{{ c.done }} of {{ c.lines.length }}</span>
				</button>
				<p class="rm-question">{{ c.area.question }}</p>
				<div
					class="rm-bar"
					role="img"
					:aria-label="`${c.done} of ${c.lines.length} done, ${c.building} being built`"
				>
					<i :style="{ width: `${(100 * c.done) / c.lines.length}%` }"></i>
					<i class="building" :style="{ width: `${(100 * c.building) / c.lines.length}%` }"></i>
				</div>
				<ul class="rm-lines">
					<li v-for="l in c.lines" :key="l.line.text">
						<span class="rm-dot" :class="l.state" :title="stateText[l.state]"></span>
						<span>
							{{ l.line.text }}
							<span v-if="l.line.polish" class="rm-faint">(polish)</span>
							<span v-if="l.count" class="rm-faint"> · {{ l.count }}</span>
						</span>
					</li>
				</ul>

				<div v-if="open === c.area.key" :id="`rm-${c.area.key}`" class="rm-detail">
					<table>
						<thead>
							<tr><th>Ability and its issues</th><th>State</th></tr>
						</thead>
						<tbody>
							<template v-for="l in c.lines" :key="l.line.text">
								<tr class="rm-ability">
									<td>{{ l.line.text }}</td>
									<td><span class="rm-dot" :class="l.state"></span> {{ stateText[l.state] }}</td>
								</tr>
								<tr v-if="l.line.issues.length === 0" class="rm-issue">
									<td class="rm-muted">Shipped before the issues began</td>
									<td></td>
								</tr>
								<tr v-for="n in l.line.issues" :key="n" class="rm-issue">
									<td>
										<a :href="issueUrl(n)">#{{ n }}</a>
										<span class="rm-muted">{{ byNumber.get(n)?.title ?? "" }}</span>
									</td>
									<td>
										<template v-if="available">
											<span class="rm-dot" :class="issueState(n)"></span>
											<a v-if="issueState(n) === 'building'" :href="pullUrl(buildingBy.get(n)!)">
												Building, #{{ buildingBy.get(n) }}
											</a>
											<template v-else>{{ stateText[issueState(n)] }}</template>
										</template>
										<span v-else class="rm-muted">Unknown</span>
									</td>
								</tr>
							</template>
						</tbody>
					</table>
					<p v-if="available" class="rm-muted rm-small">
						Issues labelled
						<a :href="`${repoUrl}/issues?q=${encodeURIComponent(`is:issue label:area:${c.area.key}`)}`">area:{{ c.area.key }}</a>:
						{{ c.closedInArea }} of {{ c.allInArea }} closed.
					</p>
				</div>
			</section>
		</div>

		<section v-if="weeks.length > 0" class="rm-weeks" aria-labelledby="rm-weeks-title">
			<h2 id="rm-weeks-title">What was closed each week, by kind</h2>
			<div v-for="w in weeks" :key="w.label" class="rm-week">
				<span class="rm-muted">{{ w.label }}</span>
				<div class="rm-track">
					<div
						class="rm-bar lg"
						:style="{ width: `${(100 * w.total) / w.max}%` }"
						role="img"
						:aria-label="kinds.map((k, i) => `${w.counts[i]} ${kindNames[k].toLowerCase()}`).join(', ')"
					>
						<i
							v-for="(k, i) in kinds"
							:key="k"
							:style="{ width: w.total === 0 ? '0' : `${(100 * w.counts[i]) / w.total}%`, background: kindColour[k] }"
							:title="`${kindNames[k]}: ${w.counts[i]}`"
						></i>
					</div>
				</div>
				<span class="rm-total">{{ w.total }} closed</span>
			</div>
			<div class="rm-legend">
				<span v-for="k in kinds" :key="k"><span class="rm-dot" :style="{ background: kindColour[k] }"></span>{{ kindNames[k] }}</span>
			</div>
		</section>
	</div>
</template>

<style scoped>
.roadmap { max-width: 1280px; margin: 0 auto; padding: 32px 24px 48px; display: flex; flex-direction: column; gap: 16px; }
.rm-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.rm-head h1 { margin: 0; font-size: 28px; line-height: 36px; font-weight: 600; letter-spacing: -0.01em; }
.rm-lede { margin: 0; max-width: 760px; color: var(--vp-c-text-2); font-size: 15px; }
.rm-lede a, .rm-detail a, .rm-weeks a { color: var(--vp-c-brand-1); }
.rm-muted { color: var(--vp-c-text-2); }
.rm-faint { color: var(--vp-c-text-3); }
.rm-small { font-size: 12px; }
.rm-block { margin: 0; }
.rm-block p { margin: 8px 0; }

.rm-building { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.rm-eyebrow { font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--vp-c-text-2); }
.rm-chip {
	display: inline-flex; gap: 6px; align-items: center; border-radius: 12px; padding: 0 10px; line-height: 24px;
	font-size: 12px; background: var(--vp-c-default-soft); color: var(--vp-c-text-1); text-decoration: none;
}
.rm-chip:hover { background: var(--vp-c-default-2); }

.rm-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.rm-card {
	display: flex; flex-direction: column; gap: 6px; padding: 16px; border-radius: 12px;
	border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg);
}
.rm-card.open { grid-column: 1 / -1; background: var(--vp-c-bg-soft); }
.rm-card-head {
	display: flex; justify-content: space-between; align-items: baseline; gap: 8px; width: 100%;
	padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.rm-card-head:hover .rm-card-title { color: var(--vp-c-brand-1); }
.rm-card-head:focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 4px; border-radius: 4px; }
.rm-card-title { font-size: 14px; font-weight: 600; line-height: 22px; }
.rm-question { margin: 0; font-size: 13px; line-height: 20px; color: var(--vp-c-text-2); }

.rm-bar { display: flex; height: 6px; border-radius: 3px; overflow: hidden; background: var(--vp-c-default-soft); margin: 4px 0; }
.rm-bar > i { display: block; height: 100%; background: var(--vp-c-success-1); }
.rm-bar > i.building { background: var(--vp-c-warning-1); }
.rm-bar.lg { height: 14px; border-radius: 4px; margin: 0; min-width: 2px; }

.rm-lines { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.rm-lines li { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; font-size: 13px; line-height: 20px; color: var(--vp-c-text-1); margin: 0; }
.rm-lines .rm-dot { transform: translateY(-1px); }

.rm-dot { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--vp-c-success-1); }
.rm-dot.building { background: var(--vp-c-warning-1); }
.rm-dot.todo { background: transparent; box-shadow: inset 0 0 0 2px var(--vp-c-text-3); }

.rm-detail { border-top: 1px solid var(--vp-c-divider); margin-top: 10px; padding-top: 4px; }
.rm-detail table { display: table; width: 100%; margin: 8px 0; border-collapse: collapse; font-size: 13px; }
.rm-detail th, .rm-detail td { border: 0; border-bottom: 1px solid var(--vp-c-divider); padding: 6px 8px; text-align: left; vertical-align: top; background: none; }
.rm-detail tr { background: none !important; border: 0; }
.rm-detail th { font-size: 12px; color: var(--vp-c-text-2); font-weight: 600; }
.rm-detail td:last-child { white-space: nowrap; width: 1%; }
.rm-detail .rm-ability td { font-weight: 600; padding-top: 12px; }
.rm-detail .rm-issue td:first-child { padding-left: 24px; }
.rm-detail .rm-issue a { margin-right: 6px; }

.rm-weeks { margin-top: 24px; display: flex; flex-direction: column; gap: 10px; }
.rm-weeks h2 { margin: 0 0 4px; padding: 0; border: 0; font-size: 18px; line-height: 28px; font-weight: 600; }
.rm-week { display: grid; grid-template-columns: 120px 1fr 90px; gap: 12px; align-items: center; font-size: 13px; }
.rm-track { min-width: 0; }
.rm-total { font-variant-numeric: tabular-nums; }
.rm-legend { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: var(--vp-c-text-2); margin-top: 4px; }
.rm-legend > span { display: inline-flex; gap: 6px; align-items: center; }

@media (max-width: 1100px) {
	.rm-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
	.roadmap { padding: 20px 16px 40px; gap: 12px; }
	.rm-head h1 { font-size: 22px; line-height: 30px; }
	.rm-cards { grid-template-columns: minmax(0, 1fr); }
	.rm-week { grid-template-columns: 76px 1fr 70px; gap: 8px; font-size: 12px; }
	.rm-detail td:last-child { white-space: normal; }
	.rm-detail .rm-issue td:first-child { padding-left: 8px; }
}
</style>
