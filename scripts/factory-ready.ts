#!/usr/bin/env node
/**
 * factory-ready: the open issues a factory thread may start now (`docs/factory/ready.md`; the proposal is
 * `docs/research/2026-12-15-software-factory.md` §4.2 step 1 and §4.4).
 *
 *   node scripts/factory-ready.ts [--json] [--why] [--include-unapproved] [--repo owner/name]
 *
 * An open issue is ready when:
 *   1. it has the label `todo`, and none of `decision`, `owner-action`, `on-evidence`, `routelab`, `tracking`
 *      (those are not a thread's work);
 *   2. every issue it is blocked by (GitHub's issue dependencies) is closed. A blocker that is an open
 *      `decision`, `owner-action` or `on-evidence` issue is named as such;
 *   3. it has the label `criteria: approved` and a criteria block that parses (`docs/factory/criteria.md`).
 *      `--include-unapproved` drops the approval (the block may be missing or malformed) and marks the row;
 *   4. no open pull request already closes it or writes its criteria, and no open pull request changes a path the
 *      issue's criteria `scope` (or a `fail_to_pass` / `guards` file) covers. The overlapping pull request is
 *      reported, not hidden.
 *
 * Order: milestone (MILESTONE_ORDER, the backlog's order; others after, by number), then size (`size: S` < M <
 * L < none), then issue number. The output is a table, or
 * `--json` for the orchestrator. `--why` adds a one-line reason for every `todo` issue that is not ready. Both
 * forms say how many `factory/*` pull requests are open against the budget of 6, and how many implementation
 * slots are free (3 minus the open `factory/*` pull requests that are not criteria pull requests).
 *
 * `selectReady` is a pure function over fetched data (the tests use it without a network). Plain Node (>= 22.18
 * strips the types); no dependencies; `gh api` for GitHub.
 */
import { execFile, execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { closedIssues, criteriaOf, criteriaPrIssues, globToRegExp } from "./criteria-check.ts";
import type { Criteria } from "./criteria-check.ts";

// ── Rules ────────────────────────────────────────────────────────────────────────────────────

/** An open issue with one of these labels blocking another keeps it out; with one of them itself, it is no thread's work. */
export const GATE_LABELS = ["decision", "owner-action", "on-evidence"];
/** Labels of issues that are not an agent thread's work (the gates, RouteLab's repository, the index). */
export const NOT_THREAD_LABELS = [...GATE_LABELS, "routelab", "tracking"];
export const APPROVED = "criteria: approved";
export const PR_BUDGET = 6;
export const IMPLEMENTATION_THREADS = 3;
export const FACTORY_BRANCH = "factory/";
/**
 * Changed files that never count as an overlap: every pull request adds its own, uniquely named changeset, and
 * nearly every one adds its "Done in" line to the plan's entry (or a line to the backlog), which rebases cleanly.
 * Counting them would let one open pull request hold every other issue back (review of #387).
 */
const SHARED_PREFIXES = [".changeset/", "docs/plans/2026-12-11-rebuild-plan.md", "docs/plans/BACKLOG.md"];
/** The milestones' progress tables, `docs/plans/threads/<milestone>/README.md`: one row per pull request, as above. */
const SHARED_FILE = /^docs\/plans\/threads\/[^/]+\/README\.md$/;
const shared = (f: string) => SHARED_PREFIXES.some((p) => f.startsWith(p)) || SHARED_FILE.test(f);
/**
 * Milestone order, by title prefix: the order of docs/plans/BACKLOG.md (#358). A milestone not listed sorts after
 * these, by its number.
 */
export const MILESTONE_ORDER = ["First publish", "API clean-up", "0.3", "0.4", "Later, on evidence", "RouteLab migration"];
const milestoneRank = (r: Row): number => {
	if (r.milestone === null) return Infinity;
	const i = MILESTONE_ORDER.findIndex((t) => r.milestoneTitle?.startsWith(t));
	return i >= 0 ? i : MILESTONE_ORDER.length + r.milestone;
};

// ── Data, as fetched ─────────────────────────────────────────────────────────────────────────

export type Blocker = { number: number; state: "open" | "closed"; labels: string[] };
export type Issue = {
	number: number;
	title: string;
	state: "open" | "closed";
	labels: string[];
	milestone: { number: number; title: string } | null;
	body: string;
	blockedBy: Blocker[];
};
export type PullRequest = { number: number; branch: string; draft: boolean; body: string; files: string[] };

export type Overlap = { pr: number; files: string[] };
export type Row = {
	number: number;
	title: string;
	milestone: number | null;
	milestoneTitle: string | null;
	size: "S" | "M" | "L" | null;
	ready: boolean;
	/** Why it is not ready, one phrase each; empty when it is. */
	reasons: string[];
	/** On a ready row: what the owner has not settled (`--include-unapproved`). */
	notes: string[];
	approved: boolean;
	/** The globs and files the criteria name; empty when the issue has no block. */
	paths: string[];
	overlaps: Overlap[];
};

export type Budget = {
	/** Open pull requests from `factory/*` branches. */
	open: number;
	limit: number;
	/** Of those, the ones that only land an issue's criteria tests. */
	criteria: number;
	/** `IMPLEMENTATION_THREADS` minus the open `factory/*` pull requests that are not criteria pull requests. */
	slots: number;
	threads: number;
};

export type Selection = { ready: Row[]; notReady: Row[]; budget: Budget };

// ── Selection ────────────────────────────────────────────────────────────────────────────────

const SIZES = ["S", "M", "L"] as const;
const sizeOf = (labels: string[]): Row["size"] => {
	const l = labels.find((x) => /^size:\s*[SML]$/.test(x));
	return l ? (l.slice(-1) as "S" | "M" | "L") : null;
};

/** The globs and files of an issue's criteria: its `scope`, and the test files of `fail_to_pass` and `guards`. */
export const criteriaPaths = (c: Criteria): string[] => [
	...new Set([...c.scope, ...c.failToPass.map((t) => t.file), ...c.guards.map((t) => t.file)]),
];

/** `a/**` and `a/*` read as the directory `a/` (a prefix); other globs as criteria-check reads them. */
export const matcher = (pattern: string): ((file: string) => boolean) => {
	const dir = /^([^*?]*)\/\*\*?$/.exec(pattern)?.[1];
	if (dir !== undefined) return (f) => f === dir || f.startsWith(`${dir}/`);
	if (!/[*?]/.test(pattern)) {
		const bare = pattern.replace(/\/$/, "");
		return (f) => f === bare || f.startsWith(`${bare}/`);
	}
	const re = globToRegExp(pattern);
	return (f) => re.test(f);
};

/** The files of `pr` that one of the patterns covers. */
export const overlapping = (patterns: string[], files: string[]): string[] => {
	const tests = patterns.map(matcher);
	return files.filter((f) => !shared(f) && tests.some((t) => t(f)));
};

export const budgetOf = (prs: PullRequest[]): Budget => {
	const factory = prs.filter((p) => p.branch.startsWith(FACTORY_BRANCH));
	const isCriteria = (p: PullRequest) => criteriaPrIssues(p.body).length > 0 && closedIssues(p.body).length === 0;
	const criteria = factory.filter(isCriteria).length;
	return {
		open: factory.length,
		limit: PR_BUDGET,
		criteria,
		slots: Math.max(0, IMPLEMENTATION_THREADS - (factory.length - criteria)),
		threads: IMPLEMENTATION_THREADS,
	};
};

const compareRows = (a: Row, b: Row): number =>
	milestoneRank(a) - milestoneRank(b) ||
	(a.size ? SIZES.indexOf(a.size) : SIZES.length) - (b.size ? SIZES.indexOf(b.size) : SIZES.length) ||
	a.number - b.number;

export const selectReady = (
	issues: Issue[],
	prs: PullRequest[],
	options: { includeUnapproved?: boolean } = {},
): Selection => {
	const rows: Row[] = [];
	for (const issue of issues) {
		if (issue.state !== "open" || !issue.labels.includes("todo")) continue;
		const reasons: string[] = [];
		const notes: string[] = [];
		const approved = issue.labels.includes(APPROVED);

		const own = issue.labels.filter((l) => NOT_THREAD_LABELS.includes(l));
		if (own.length > 0) reasons.push(`not a thread's work (${own.join(", ")})`);

		const open = issue.blockedBy.filter((b) => b.state === "open").sort((a, b) => a.number - b.number);
		if (open.length > 0) {
			const named = open.map((b) => {
				const gate = b.labels.filter((l) => GATE_LABELS.includes(l));
				return `#${b.number}${gate.length > 0 ? ` (${gate.join(", ")})` : ""}`;
			});
			reasons.push(`blocked by open ${named.join(", ")}`);
		}

		const found = criteriaOf(issue.number, issue.body);
		let paths: string[] = [];
		if (found.kind === "criteria") paths = criteriaPaths(found.criteria);
		if (approved) {
			if (found.kind === "none") reasons.push("labelled approved, but the body has no criteria block");
			else if (found.kind === "error") reasons.push(`labelled approved, but the criteria block does not parse: ${firstLine(found.error)}`);
		} else if (!options.includeUnapproved) {
			reasons.push(found.kind === "none" ? "criteria not approved (no block yet)" : "criteria not approved");
		} else {
			notes.push(
				found.kind === "criteria" ? "unapproved" : found.kind === "none" ? "unapproved, no criteria block" : "unapproved, block does not parse",
			);
			if (found.kind !== "criteria") notes.push("paths unknown");
		}

		const overlaps: Overlap[] = [];
		for (const pr of prs) {
			const named = closedIssues(pr.body).includes(issue.number);
			const writes = criteriaPrIssues(pr.body).includes(issue.number);
			if (named || writes) {
				reasons.push(`PR #${pr.number} ${named ? "closes" : "writes the criteria of"} it`);
				continue;
			}
			const files = overlapping(paths, pr.files);
			if (files.length > 0) overlaps.push({ pr: pr.number, files });
		}
		for (const o of overlaps) reasons.push(`paths overlap open PR #${o.pr} (${fileList(o.files)})`);

		rows.push({
			number: issue.number,
			title: issue.title,
			milestone: issue.milestone?.number ?? null,
			milestoneTitle: issue.milestone?.title ?? null,
			size: sizeOf(issue.labels),
			ready: reasons.length === 0,
			reasons,
			notes: reasons.length === 0 ? notes : [],
			approved,
			paths,
			overlaps,
		});
	}
	rows.sort(compareRows);
	return { ready: rows.filter((r) => r.ready), notReady: rows.filter((r) => !r.ready), budget: budgetOf(prs) };
};

const firstLine = (s: string) => s.split("\n")[0]!;
const fileList = (files: string[]) => (files.length <= 2 ? files.join(", ") : `${files.slice(0, 2).join(", ")} and ${files.length - 2} more`);

// ── Output ───────────────────────────────────────────────────────────────────────────────────

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const pad = (s: string, n: number) => s.padEnd(n);

export const budgetLine = (b: Budget): string => {
	const full = b.open >= b.limit ? "; the budget is full, so no new thread yet" : "";
	return `factory PRs open: ${b.open}/${b.limit} (${b.criteria} criteria)${full}\nready slots: ${b.slots} of ${b.threads} implementation threads (start at most ${Math.max(0, Math.min(b.slots, b.limit - b.open))})`;
};

const rowCells = (r: Row) => [`#${r.number}`, r.milestone === null ? "-" : `m${r.milestone}`, r.size ?? "-"];

export const render = (s: Selection, options: { why?: boolean } = {}): string => {
	const out: string[] = [budgetLine(s.budget), ""];
	if (s.ready.length === 0) out.push("no issue is ready");
	else {
		out.push(`ready (${s.ready.length}), in the order to start them:`);
		for (const r of s.ready) {
			const [n, m, size] = rowCells(r);
			out.push(`  ${pad(n!, 5)} ${pad(m!, 3)} ${pad(size!, 2)} ${clip(r.title, 72)}${r.notes.length > 0 ? `  [${r.notes.join("; ")}]` : ""}`);
		}
	}
	if (options.why) {
		out.push("", `not ready (${s.notReady.length}):`);
		for (const r of s.notReady) {
			const [n, m, size] = rowCells(r);
			out.push(`  ${pad(n!, 5)} ${pad(m!, 3)} ${pad(size!, 2)} ${r.reasons.join("; ")}`);
		}
	}
	out.push("", "m<n> is the GitHub milestone number; milestones sort in the backlog's order (MILESTONE_ORDER); sizes S < M < L");
	return out.join("\n");
};

export const toJson = (s: Selection, options: { why?: boolean } = {}) => ({
	budget: s.budget,
	ready: s.ready,
	...(options.why ? { notReady: s.notReady } : {}),
});

// ── GitHub ───────────────────────────────────────────────────────────────────────────────────

const run = promisify(execFile);

const api = async <T>(path: string, paginate = true): Promise<T> => {
	const args = paginate ? ["api", "--paginate", "--slurp", path] : ["api", path];
	const { stdout } = await run("gh", args, { maxBuffer: 256 * 1024 * 1024 });
	const json = JSON.parse(stdout) as unknown;
	return (paginate ? (json as unknown[]).flat() : json) as T;
};

/** Runs `f` over `items`, `n` at a time, in order. */
const pool = async <A, B>(items: A[], n: number, f: (a: A) => Promise<B>): Promise<B[]> => {
	const out = Array.from<B>({ length: items.length });
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await f(items[i]!);
			}
		}),
	);
	return out;
};

type ApiLabel = { name: string } | string;
const labelNames = (labels: ApiLabel[]) => labels.map((l) => (typeof l === "string" ? l : l.name));

export const fetchData = async (repo: string): Promise<{ issues: Issue[]; prs: PullRequest[] }> => {
	type ApiIssue = {
		number: number;
		title: string;
		state: "open" | "closed";
		labels: ApiLabel[];
		milestone: { number: number; title: string } | null;
		body: string | null;
		pull_request?: unknown;
		issue_dependencies_summary?: { total_blocked_by?: number };
	};
	type ApiBlocker = { number: number; state: "open" | "closed"; labels: ApiLabel[] };
	type ApiPr = { number: number; head: { ref: string }; draft?: boolean; body: string | null };

	const [rawIssues, rawPrs] = await Promise.all([
		api<ApiIssue[]>(`repos/${repo}/issues?state=open&labels=todo&per_page=100`),
		api<ApiPr[]>(`repos/${repo}/pulls?state=open&per_page=100`),
	]);
	const todo = rawIssues.filter((i) => i.pull_request === undefined);
	const [issues, prs] = await Promise.all([
		pool(todo, 8, async (i): Promise<Issue> => {
			// Without the summary (an older server), ask every issue.
			const blocked = i.issue_dependencies_summary?.total_blocked_by;
			const blockers = blocked === 0 ? [] : await api<ApiBlocker[]>(`repos/${repo}/issues/${i.number}/dependencies/blocked_by?per_page=100`);
			return {
				number: i.number,
				title: i.title,
				state: i.state,
				labels: labelNames(i.labels),
				milestone: i.milestone ? { number: i.milestone.number, title: i.milestone.title } : null,
				body: i.body ?? "",
				blockedBy: blockers.map((b) => ({ number: b.number, state: b.state, labels: labelNames(b.labels) })),
			};
		}),
		pool(rawPrs, 8, async (p): Promise<PullRequest> => {
			const files = await api<Array<{ filename: string; previous_filename?: string }>>(`repos/${repo}/pulls/${p.number}/files?per_page=100`);
			return {
				number: p.number,
				branch: p.head.ref,
				draft: p.draft ?? false,
				body: p.body ?? "",
				files: files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])),
			};
		}),
	]);
	return { issues, prs };
};

// ── The command line ─────────────────────────────────────────────────────────────────────────

const usage = (message: string): never => {
	console.error(`factory-ready: ${message}\nusage: node scripts/factory-ready.ts [--json] [--why] [--include-unapproved] [--repo owner/name]`);
	process.exit(2);
};

const repoName = (): string =>
	process.env.GITHUB_REPOSITORY ?? execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { encoding: "utf8" }).trim();

const main = async () => {
	const argv = process.argv.slice(2);
	const flags = new Set<string>();
	let repo: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--repo") repo = argv[++i] ?? usage("--repo needs owner/name");
		else if (["--json", "--why", "--include-unapproved"].includes(a)) flags.add(a);
		else usage(`unknown argument ${a}`);
	}
	const { issues, prs } = await fetchData(repo ?? repoName());
	const selection = selectReady(issues, prs, { includeUnapproved: flags.has("--include-unapproved") });
	const why = flags.has("--why");
	console.log(flags.has("--json") ? JSON.stringify(toJson(selection, { why }), null, 2) : render(selection, { why }));
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) await main();
