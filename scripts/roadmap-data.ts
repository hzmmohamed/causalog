#!/usr/bin/env node
/**
 * roadmap-data: the issues the docs site's roadmap page (`docs-site/roadmap.md`) reads, fetched from GitHub when the
 * site builds (`pnpm docs:build`, `pnpm docs:dev`).
 *
 *   node scripts/roadmap-data.ts      write `docs-site/roadmap/issues.json` (git-ignored)
 *
 * With `GITHUB_TOKEN` set, it asks GitHub's GraphQL API for every issue (state, labels, milestone, closedAt) and
 * every open pull request's closing issues: an open issue that an open pull request closes is "building". Issues of
 * the consumer-migration milestone (label `routelab`) are left out: the page is public (DR-17).
 *
 * It never fails the build. With no token, no network or an error from GitHub, it writes `{ "available": false }`
 * and a reason, and the page says its data is unavailable. Plain Node (>= 22.18 strips the types).
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const out = join(root, "docs-site", "roadmap", "issues.json")
const owner = "hzmmohamed"
const name = "causalog"

export interface RoadmapIssue {
	readonly number: number
	readonly title: string
	readonly state: "OPEN" | "CLOSED"
	readonly stateReason: string | null
	readonly closedAt: string | null
	readonly milestone: string | null
	readonly labels: ReadonlyArray<string>
}

export interface RoadmapBuilding {
	readonly issue: number
	readonly pr: number
	readonly prTitle: string
}

export type RoadmapData =
	| {
			readonly available: true
			readonly fetchedAt: string
			readonly commit: string | null
			readonly repo: string
			readonly issues: ReadonlyArray<RoadmapIssue>
			readonly building: ReadonlyArray<RoadmapBuilding>
	  }
	| { readonly available: false; readonly fetchedAt: string; readonly reason: string }

const issuesQuery = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number title state stateReason closedAt milestone { title } labels(first: 30) { nodes { name } } }
    }
  }
}`

const pullsQuery = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: OPEN) {
      pageInfo { hasNextPage endCursor }
      nodes { number title closingIssuesReferences(first: 20) { nodes { number } } }
    }
  }
}`

interface Page<T> {
	readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null }
	readonly nodes: ReadonlyArray<T>
}

const graphql = async (token: string, query: string, after: string | null): Promise<any> => {
	const response = await fetch("https://api.github.com/graphql", {
		method: "POST",
		headers: { authorization: `bearer ${token}`, "content-type": "application/json", "user-agent": "causalog-docs" },
		body: JSON.stringify({ query, variables: { owner, name, after } }),
		signal: AbortSignal.timeout(20_000),
	})
	if (!response.ok) throw new Error(`GitHub answered ${response.status} ${response.statusText}`)
	const body = (await response.json()) as { data?: any; errors?: ReadonlyArray<{ message: string }> }
	if (body.errors !== undefined && body.errors.length > 0) throw new Error(body.errors.map((e) => e.message).join("; "))
	return body.data.repository
}

const all = async <T>(token: string, query: string, key: string): Promise<Array<T>> => {
	const nodes: Array<T> = []
	let after: string | null = null
	for (let page = 0; page < 20; page++) {
		const connection: Page<T> = (await graphql(token, query, after))[key]
		nodes.push(...connection.nodes)
		if (!connection.pageInfo.hasNextPage) break
		after = connection.pageInfo.endCursor
	}
	return nodes
}

const fetchData = async (token: string): Promise<RoadmapData> => {
	const started = Date.now()
	const [rawIssues, rawPulls] = await Promise.all([all<any>(token, issuesQuery, "issues"), all<any>(token, pullsQuery, "pullRequests")])
	const issues: Array<RoadmapIssue> = rawIssues
		.map((i) => ({
			number: i.number,
			title: i.title,
			state: i.state,
			stateReason: i.stateReason ?? null,
			closedAt: i.closedAt ?? null,
			milestone: i.milestone?.title ?? null,
			labels: i.labels.nodes.map((l: { name: string }) => l.name),
		}))
		.filter((i) => !i.labels.includes("routelab") && !/routelab/i.test(i.milestone ?? ""))
	const open = new Set(issues.filter((i) => i.state === "OPEN").map((i) => i.number))
	const building: Array<RoadmapBuilding> = rawPulls.flatMap((pr) =>
		pr.closingIssuesReferences.nodes
			.filter((ref: { number: number }) => open.has(ref.number))
			.map((ref: { number: number }) => ({ issue: ref.number, pr: pr.number, prTitle: pr.title }))
	)
	console.log(
		`roadmap-data: ${issues.length} issues, ${building.length} building, in ${((Date.now() - started) / 1000).toFixed(1)} s`
	)
	return {
		available: true,
		fetchedAt: new Date().toISOString(),
		commit: process.env.GITHUB_SHA ?? null,
		repo: `${owner}/${name}`,
		issues,
		building,
	}
}

const main = async () => {
	const token = process.env.GITHUB_TOKEN
	let data: RoadmapData
	if (token === undefined || token === "") {
		data = { available: false, fetchedAt: new Date().toISOString(), reason: "no GITHUB_TOKEN" }
	} else {
		try {
			data = await fetchData(token)
		} catch (error) {
			data = { available: false, fetchedAt: new Date().toISOString(), reason: String(error) }
		}
	}
	if (!data.available) console.log(`roadmap-data: unavailable (${data.reason}); the roadmap page says so`)
	mkdirSync(dirname(out), { recursive: true })
	writeFileSync(out, JSON.stringify(data, null, "\t") + "\n")
}

await main()
