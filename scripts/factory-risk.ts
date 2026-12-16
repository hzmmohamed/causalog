#!/usr/bin/env node
/**
 * factory-risk: the risk floor of a pull request, from its diff (`docs/factory/risk.md`; the proposal is
 * `docs/research/2026-12-15-software-factory.md` §4.2 step 6).
 *
 *   node scripts/factory-risk.ts --base <ref> --head <ref> [--pr <n>] [options]
 *   node scripts/factory-risk.ts --files <path>... [options]
 *
 *   options: --rules <file>          the rules (default: `.github/factory-risk.json` as the base has it; with
 *                                    `--files`, the working tree's)
 *            --criteria-file <f>     an issue body (Markdown) whose criteria block may carry `risk_floor`; repeatable
 *            --risk-floor <level>    raise the floor to low, medium or high; repeatable
 *            --pr <n>                read the PR's body with `gh api`, and the `risk_floor` of each issue it closes
 *            --json                  machine output
 *
 * - Each changed file gets the risk of the first rule whose `paths` match it (and no `except`), or the rules'
 *   `default`. A rename counts as a deletion and an addition, so both paths are classified.
 * - Facts raise the floor: an API report (`api/*.api.md`) that loses an export or changes one's kind is a
 *   removal; one that only gains exports is additive. A `watch` entry raises it when the value its pattern
 *   captures in a file differs between the base and the head (the sync protocol version).
 * - A criteria block's `risk_floor` raises the floor, never lowers it.
 * - The floor is the highest of all of these. It prints a table, or `--json`, and writes `risk=<floor>` to
 *   `$GITHUB_OUTPUT`. Exit 0 whatever the floor; 1 when the rules or a block are malformed; 2 on bad usage.
 *
 * The rules are read from the BASE (`git show <base>:.github/factory-risk.json`), never the head, so a pull
 * request cannot lower its own floor; CI runs this script as the base has it, as criteria-check does. Plain Node
 * (>= 22.18 strips the types); no dependencies.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const RULES_PATH = ".github/factory-risk.json";

export const LEVELS = ["low", "medium", "high"] as const;
export type Risk = (typeof LEVELS)[number];

export class RiskError extends Error {}

const isRisk = (v: unknown): v is Risk => typeof v === "string" && (LEVELS as readonly string[]).includes(v);
export const maxRisk = (...risks: Risk[]): Risk => risks.reduce<Risk>((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a), "low");

// ── Globs (the same dialect as criteria-check: `*` within a segment, `**` across) ─────────────

export const globToRegExp = (glob: string): RegExp => {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (c === "*" && glob[i + 1] === "*") {
			if (glob[i + 2] === "/") {
				out += "(?:.*/)?";
				i += 2;
			} else {
				out += ".*";
				i += 1;
			}
		} else if (c === "*") out += "[^/]*";
		else if (c === "?") out += "[^/]";
		else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
};

// ── The rules file ────────────────────────────────────────────────────────────────────────────

export type Rule = { risk: Risk; paths: string[]; except: string[]; why: string; match: RegExp[]; skip: RegExp[] };
export type Watch = { file: string; pattern: RegExp; risk: Risk; why: string };
export type Rules = {
	default: Risk;
	rules: Rule[];
	apiReports: { paths: RegExp[]; globs: string[]; removal: Risk; additive: Risk; why: string } | undefined;
	watch: Watch[];
};

const strings = (v: unknown, where: string): string[] => {
	if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw new RiskError(`${where}: expected a list of strings`);
	return v as string[];
};

const KNOWN = new Set(["$comment", "version", "default", "rules", "api_reports", "watch"]);

/** Validates the rules file; an unknown key or a bad value is an error, never ignored. */
export const parseRules = (text: string): Rules => {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		throw new RiskError(`the rules are not JSON: ${(e as Error).message}`);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new RiskError("the rules must be an object");
	const r = raw as Record<string, unknown>;
	for (const k of Object.keys(r)) if (!KNOWN.has(k)) throw new RiskError(`unknown key ${k}`);
	if (r.version !== 1) throw new RiskError(`version must be 1, not ${JSON.stringify(r.version)}`);
	if (!isRisk(r.default)) throw new RiskError("default must be low, medium or high");
	if (!Array.isArray(r.rules)) throw new RiskError("rules must be a list");
	const rules = r.rules.map((x: unknown, i): Rule => {
		const where = `rules[${i}]`;
		if (typeof x !== "object" || x === null) throw new RiskError(`${where}: expected an object`);
		const o = x as Record<string, unknown>;
		for (const k of Object.keys(o)) if (!["risk", "paths", "except", "why"].includes(k)) throw new RiskError(`${where}: unknown key ${k}`);
		if (!isRisk(o.risk)) throw new RiskError(`${where}: risk must be low, medium or high`);
		const paths = strings(o.paths, `${where}.paths`);
		const except = o.except === undefined ? [] : strings(o.except, `${where}.except`);
		if (typeof o.why !== "string" || o.why === "") throw new RiskError(`${where}: why is required`);
		return { risk: o.risk, paths, except, why: o.why, match: paths.map(globToRegExp), skip: except.map(globToRegExp) };
	});
	let apiReports: Rules["apiReports"];
	if (r.api_reports !== undefined) {
		const a = r.api_reports as Record<string, unknown>;
		if (!isRisk(a.removal) || !isRisk(a.additive)) throw new RiskError("api_reports: removal and additive must be low, medium or high");
		const globs = strings(a.paths, "api_reports.paths");
		apiReports = { globs, paths: globs.map(globToRegExp), removal: a.removal, additive: a.additive, why: typeof a.why === "string" ? a.why : "" };
	}
	const watch = (r.watch === undefined ? [] : (r.watch as unknown[])).map((x, i): Watch => {
		const o = x as Record<string, unknown>;
		if (typeof o.file !== "string" || typeof o.pattern !== "string" || !isRisk(o.risk) || typeof o.why !== "string") {
			throw new RiskError(`watch[${i}]: file, pattern, risk and why are required`);
		}
		let pattern: RegExp;
		try {
			pattern = new RegExp(o.pattern, "m");
		} catch (e) {
			throw new RiskError(`watch[${i}]: bad pattern: ${(e as Error).message}`);
		}
		return { file: o.file, pattern, risk: o.risk, why: o.why };
	});
	return { default: r.default, rules, apiReports, watch };
};

export type FileRisk = { path: string; status: string; risk: Risk; rule: string; why: string };

/** The first rule that matches the path decides; no match is the default. */
export const classify = (path: string, rules: Rules): Omit<FileRisk, "status"> => {
	for (const rule of rules.rules) {
		const at = rule.match.findIndex((m) => m.test(path));
		if (at !== -1 && !rule.skip.some((s) => s.test(path))) return { path, risk: rule.risk, rule: rule.paths[at]!, why: rule.why };
	}
	return { path, risk: rules.default, rule: "(default)", why: "no rule matches" };
};

// ── API reports ───────────────────────────────────────────────────────────────────────────────

/** Each export of an API report, keyed by entry point and name, with its kind. */
export const reportExports = (text: string): Map<string, string> => {
	const out = new Map<string, string>();
	let entry = "";
	for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
		const heading = /^##\s+`([^`]+)`/.exec(line);
		if (heading !== null) {
			entry = heading[1]!;
			continue;
		}
		const row = /^\|\s*`([^`]+)`\s*\|\s*([^|]*?)\s*\|/.exec(line);
		if (row !== null) out.set(`${entry} ${row[1]}`, row[2]!);
	}
	return out;
};

export type ApiChange = { file: string; change: "removal" | "additive" | "none"; removed: string[]; added: string[]; kindChanged: string[] };

/** Base and head text of one report (undefined: the file is absent). */
export const apiChange = (file: string, base: string | undefined, head: string | undefined): ApiChange => {
	const b = base === undefined ? new Map<string, string>() : reportExports(base);
	const h = head === undefined ? new Map<string, string>() : reportExports(head);
	const removed = [...b.keys()].filter((k) => !h.has(k));
	const added = [...h.keys()].filter((k) => !b.has(k));
	const kindChanged = [...b.keys()].filter((k) => h.has(k) && h.get(k) !== b.get(k));
	const change = removed.length > 0 || kindChanged.length > 0 ? "removal" : added.length > 0 ? "additive" : "none";
	return { file, change, removed, added, kindChanged };
};

// ── Criteria blocks ───────────────────────────────────────────────────────────────────────────

/**
 * The `risk_floor` of the criteria block in an issue body (a fenced `yaml` block whose first key is
 * `criteria:`), or undefined. A value other than low, medium or high is an error. Only the top-level key is read;
 * criteria-check parses and validates the whole block.
 */
export const riskFloorOf = (markdown: string): Risk | undefined => {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	let found: Risk | undefined;
	for (let i = 0; i < lines.length; i++) {
		const open = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)/.exec(lines[i]!);
		if (open === null) continue;
		const fence = open[1]!;
		const body: string[] = [];
		let j = i + 1;
		for (; j < lines.length; j++) {
			const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]!);
			if (close !== null && close[1]![0] === fence[0] && close[1]!.length >= fence.length) break;
			body.push(lines[j]!);
		}
		i = j;
		const first = body.find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
		if (!/^(ya?ml)$/i.test(open[2]!) || first === undefined || !/^criteria:(\s|$)/.test(first)) continue;
		for (const l of body) {
			const m = /^risk_floor:\s*(.*?)\s*(?:\s#.*)?$/.exec(l);
			if (m === null) continue;
			const value = m[1]!.replace(/^(["'])(.*)\1$/, "$2");
			if (!isRisk(value)) throw new RiskError(`risk_floor must be low, medium or high, not ${JSON.stringify(value)}`);
			found = found === undefined ? value : maxRisk(found, value);
		}
	}
	return found;
};

/** Issues the body closes with GitHub's keywords (as criteria-check reads them). */
export const closedIssues = (body: string, repo?: string): number[] => {
	const found = new Set<number>();
	const keyword = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi;
	for (const m of body.matchAll(keyword)) {
		if (m[1] !== undefined && (repo === undefined || m[1].toLowerCase() !== repo.toLowerCase())) continue;
		found.add(Number(m[2]));
	}
	return [...found];
};

// ── The assessment ────────────────────────────────────────────────────────────────────────────

export type Change = { status: string; path: string };
export type Fact = { kind: "api_report" | "watch" | "criteria"; subject: string; risk: Risk; detail: string };
export type Assessment = { floor: Risk; rules: string; files: FileRisk[]; facts: Fact[] };

export type AssessInput = {
	rules: Rules;
	rulesFrom: string;
	changes: Change[];
	/** File text at the base and at the head; undefined when absent or when no refs were given. */
	base?: (path: string) => string | undefined;
	head?: (path: string) => string | undefined;
	criteria?: Array<{ subject: string; risk: Risk }>;
};

export const assess = ({ rules, rulesFrom, changes, base, head, criteria = [] }: AssessInput): Assessment => {
	const files = changes.map((c) => ({ ...classify(c.path, rules), status: c.status }));
	const facts: Fact[] = [];
	if (base !== undefined && head !== undefined) {
		if (rules.apiReports !== undefined) {
			for (const c of changes) {
				if (!rules.apiReports.paths.some((m) => m.test(c.path))) continue;
				const a = apiChange(c.path, base(c.path), head(c.path));
				if (a.change === "none") continue;
				const names = (l: string[]) => l.map((k) => k.replace(/^\S+ /, "")).join(", ");
				const detail =
					a.change === "removal"
						? [a.removed.length > 0 ? `removed ${names(a.removed)}` : "", a.kindChanged.length > 0 ? `kind changed: ${names(a.kindChanged)}` : ""].filter((s) => s !== "").join("; ")
						: `added ${names(a.added)}`;
				facts.push({ kind: "api_report", subject: `${c.path}: ${a.change}`, risk: a.change === "removal" ? rules.apiReports.removal : rules.apiReports.additive, detail });
			}
		}
		const changed = new Set(changes.map((c) => c.path));
		for (const w of rules.watch) {
			if (!changed.has(w.file)) continue;
			const value = (text: string | undefined) => (text === undefined ? undefined : (w.pattern.exec(text)?.[1] ?? w.pattern.exec(text)?.[0]));
			const before = value(base(w.file));
			const after = value(head(w.file));
			if (before !== after) facts.push({ kind: "watch", subject: w.file, risk: w.risk, detail: `${w.why}: ${before ?? "(none)"} -> ${after ?? "(none)"}` });
		}
	}
	for (const c of criteria) facts.push({ kind: "criteria", subject: c.subject, risk: c.risk, detail: "risk_floor of the criteria block" });
	const floor = maxRisk(...files.map((f) => f.risk), ...facts.map((f) => f.risk));
	return { floor, rules: rulesFrom, files, facts };
};

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export const report = (a: Assessment): string => {
	const lines = [`factory-risk: floor **${a.floor}** (rules: ${a.rules})`, ""];
	if (a.files.length === 0) lines.push("No changed files.");
	else {
		lines.push("| File | Status | Risk | Rule | Why |", "|---|---|---|---|---|");
		const order = [...a.files].sort((x, y) => LEVELS.indexOf(y.risk) - LEVELS.indexOf(x.risk) || x.path.localeCompare(y.path));
		for (const f of order) lines.push(`| \`${cell(f.path)}\` | ${f.status} | ${f.risk} | \`${cell(f.rule)}\` | ${cell(f.why)} |`);
	}
	if (a.facts.length > 0) {
		lines.push("", "| Fact | Subject | Risk | Detail |", "|---|---|---|---|");
		for (const f of a.facts) lines.push(`| ${f.kind} | ${cell(f.subject)} | ${f.risk} | ${cell(f.detail)} |`);
	}
	return lines.join("\n");
};

// ── The command line ──────────────────────────────────────────────────────────────────────────

const git = (args: string[], quiet = false): string =>
	execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", quiet ? "ignore" : "inherit"] });

const show = (ref: string) => (path: string) => {
	try {
		return git(["show", `${ref}:${path}`], true);
	} catch {
		return undefined;
	}
};

const ghBody = (path: string): string => execFileSync("gh", ["api", path, "--jq", ".body // \"\""], { encoding: "utf8" });

const repoName = (): string =>
	process.env.GITHUB_REPOSITORY ?? execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { encoding: "utf8" }).trim();

function usage(message: string): never {
	console.error(`factory-risk: ${message}\nusage: see the header of scripts/factory-risk.ts`);
	process.exit(2);
}

type Args = { flags: Map<string, string[]>; files: string[]; json: boolean };

const parseArgs = (argv: string[]): Args => {
	const flags = new Map<string, string[]>();
	const files: string[] = [];
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--json") json = true;
		else if (a === "--files") {
			while (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) files.push(argv[++i]!);
			if (files.length === 0) usage("--files needs at least one path");
		} else if (a.startsWith("--") && argv[i + 1] !== undefined) flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), argv[++i]!]);
		else usage(`bad argument ${a}`);
	}
	const allowed = new Set(["base", "head", "rules", "criteria-file", "risk-floor", "pr"]);
	for (const k of flags.keys()) if (!allowed.has(k)) usage(`unknown option --${k}`);
	return { flags, files, json };
};

const main = () => {
	const args = parseArgs(process.argv.slice(2));
	const one = (name: string) => args.flags.get(name)?.[0];
	const baseRef = one("base");
	const headRef = one("head");
	if (args.files.length > 0 && (baseRef !== undefined || headRef !== undefined)) usage("give --files or --base and --head, not both");
	if (args.files.length === 0 && (baseRef === undefined || headRef === undefined)) usage("--base and --head, or --files, are required");

	try {
		const rulesFile = one("rules");
		let rulesText: string | undefined;
		let rulesFrom: string;
		if (rulesFile !== undefined) {
			rulesText = readFileSync(rulesFile, "utf8");
			rulesFrom = rulesFile;
		} else if (baseRef !== undefined) {
			rulesText = show(baseRef)(RULES_PATH);
			rulesFrom = `${RULES_PATH} at ${baseRef}`;
			if (rulesText === undefined) throw new RiskError(`${RULES_PATH} is not on ${baseRef}; pass --rules`);
		} else {
			rulesText = readFileSync(RULES_PATH, "utf8");
			rulesFrom = `${RULES_PATH} (working tree)`;
		}
		const rules = parseRules(rulesText);

		let changes: Change[];
		let base: AssessInput["base"];
		let head: AssessInput["head"];
		if (baseRef !== undefined && headRef !== undefined) {
			const mergeBase = git(["merge-base", baseRef, headRef]).trim();
			changes = git(["diff", "--name-status", "--no-renames", `${mergeBase}..${headRef}`])
				.split("\n")
				.filter((l) => l !== "")
				.map((l) => {
					const [status, path] = l.split("\t");
					return { status: status!, path: path! };
				});
			base = show(mergeBase);
			head = show(headRef);
		} else changes = args.files.map((path) => ({ status: "?", path }));

		const criteria: Array<{ subject: string; risk: Risk }> = [];
		for (const level of args.flags.get("risk-floor") ?? []) {
			if (!isRisk(level)) usage(`--risk-floor must be low, medium or high, not ${level}`);
			criteria.push({ subject: "--risk-floor", risk: level });
		}
		for (const file of args.flags.get("criteria-file") ?? []) {
			const risk = riskFloorOf(readFileSync(file, "utf8"));
			if (risk !== undefined) criteria.push({ subject: file, risk });
		}
		const pr = one("pr");
		if (pr !== undefined) {
			const repo = repoName();
			for (const n of closedIssues(ghBody(`repos/${repo}/pulls/${pr}`), repo)) {
				const risk = riskFloorOf(ghBody(`repos/${repo}/issues/${n}`));
				if (risk !== undefined) criteria.push({ subject: `#${n}`, risk });
			}
		}

		const result = assess({ rules, rulesFrom, changes, base, head, criteria });
		const text = args.json ? JSON.stringify(result, null, 2) : report(result);
		console.log(text);
		if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `risk=${result.floor}\n`);
		if (!args.json && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
	} catch (e) {
		if (e instanceof RiskError) {
			console.error(`factory-risk: ${e.message}`);
			process.exit(1);
		}
		throw e;
	}
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) main();
