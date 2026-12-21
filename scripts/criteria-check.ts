#!/usr/bin/env node
/**
 * criteria-check: a pull request meets the completion criteria of the issues it closes
 * (`docs/factory/criteria.md`; the proposal is `docs/research/2026-12-15-software-factory.md` §3.2).
 *
 *   node scripts/criteria-check.ts plan    (--pr <n> | --body-file <f>) [--issue-file <n>=<f>]...
 *   node scripts/criteria-check.ts results --out <file>
 *   node scripts/criteria-check.ts check   (--pr <n> | --body-file <f>) [--issue-file <n>=<f>]...
 *                                          --base <ref> --head <ref> --base-results <f> --head-results <f>
 *
 * - `plan` reads the pull request's body, finds the issues it closes (`Closes #n`, GitHub's keywords) and the
 *   issues it writes criteria for (`Criteria for #n`), fetches each issue's body (`gh api`, so `GH_TOKEN` in CI)
 *   and parses its criteria block. It prints what applies and writes `needed=true|false` to `$GITHUB_OUTPUT`:
 *   when nothing applies, CI skips the two test runs.
 * - `results` runs every workspace package's vitest suite in the current checkout with the JSON reporter and
 *   writes the merged results (test file relative to the checkout, full name, title, status).
 * - `check` decides, from the two checkouts' results and `git` at the two refs, and prints a table (also to
 *   `$GITHUB_STEP_SUMMARY`). It fails (exit 1) when, for an issue the PR closes:
 *   - a named fail-to-pass test is missing, skipped or still `.fails` at the head, or does not pass there;
 *   - it is not on the base as `.fails`, or its body passes on the base (never a fail-to-pass test);
 *   - its body changed beyond removing `.fails` and its `// @ts-expect-error #n: not built yet` lines (a
 *     guard's body: at all), or a marker for #n is left or added anywhere in a changed test file;
 *   - a test of the base disappeared, became skip or todo, failed, or was made `.fails` (vitest's JSON results,
 *     base against head), unless the block retires it;
 *   - a declared artefact is missing, a `laws` file changed, or the diff touches a path outside `scope`.
 *   For a criteria PR (`Criteria for #n`): each fail-to-pass test is added as `.fails` and its body fails on
 *   today's code, each guard is added and passes, no test of the base is lost, and the diff touches only test
 *   files within `scope`. Not-built-yet markers name #n and sit only in #n's fail-to-pass tests; never in a guard.
 *   A PR that names no issue with a criteria block passes with a note; a malformed block fails.
 *
 * CI runs this script as the BASE has it (`git show <base>:scripts/criteria-check.ts`), never the head's, so a
 * pull request cannot loosen its own check. Plain Node (>= 22.18 strips the types); no dependencies.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

// ── The YAML subset ──────────────────────────────────────────────────────────────────────────
//
// Block mappings and sequences by indentation (spaces), `- key: value` items, plain, single- and double-quoted
// scalars, one-line flow sequences of scalars (`[a, "b"]`), folded (`>`) and literal (`|`) block scalars, and
// `#` comments. Anything else (anchors, tags, flow mappings, multi-line flow, tabs) is an error, never a guess.

export type Yaml = string | number | boolean | null | Yaml[] | { [key: string]: Yaml };

export class CriteriaError extends Error {}

type Line = { n: number; indent: number; text: string };

const KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?=\s|$)/;

/** Index of a `#` comment outside quotes (one preceded by whitespace or at the start), or -1. */
const commentAt = (text: string): number => {
	let quote: string | undefined;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (quote === '"') {
			if (c === "\\") i++;
			else if (c === '"') quote = undefined;
		} else if (quote === "'") {
			if (c === "'") {
				if (text[i + 1] === "'") i++;
				else quote = undefined;
			}
		} else if (c === '"' || c === "'") {
			// A quote opens a quoted scalar only where one may start.
			if (i === 0 || /[\s[,]/.test(text[i - 1]!)) quote = c;
		} else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
			return i;
		}
	}
	return -1;
};

const stripComment = (text: string): string => {
	const at = commentAt(text);
	return (at === -1 ? text : text.slice(0, at)).trimEnd();
};

const significant = (line: Line | undefined): boolean =>
	line !== undefined && line.text.trim() !== "" && !line.text.trimStart().startsWith("#");

const fail = (n: number, message: string): never => {
	throw new CriteriaError(`line ${n}: ${message}`);
};

const parseQuoted = (text: string, n: number): { value: string; rest: string } => {
	if (text[0] === '"') {
		for (let i = 1; i < text.length; i++) {
			if (text[i] === "\\") i++;
			else if (text[i] === '"') {
				try {
					return { value: JSON.parse(text.slice(0, i + 1)) as string, rest: text.slice(i + 1) };
				} catch {
					return fail(n, `bad escape in ${text.slice(0, i + 1)}`);
				}
			}
		}
		return fail(n, "unterminated double-quoted string");
	}
	let value = "";
	for (let i = 1; i < text.length; i++) {
		if (text[i] === "'") {
			if (text[i + 1] === "'") {
				value += "'";
				i++;
			} else return { value, rest: text.slice(i + 1) };
		} else value += text[i];
	}
	return fail(n, "unterminated single-quoted string");
};

const plain = (text: string, n: number): Yaml => {
	if (/^[&*!%@`|>{]/.test(text)) fail(n, `unsupported YAML (${text[0]}): quote the value`);
	if (/:\s|:$/.test(text)) fail(n, `a plain value may not contain ": ": quote it (${text})`);
	if (text === "true" || text === "false") return text === "true";
	if (text === "null" || text === "~") return null;
	if (/^-?\d+$/.test(text)) return Number(text);
	return text;
};

/** One scalar or a one-line flow sequence; `text` has no comment. */
const parseScalar = (raw: string, n: number): Yaml => {
	const text = raw.trim();
	if (text === "") return null;
	if (text.startsWith('"') || text.startsWith("'")) {
		const { value, rest } = parseQuoted(text, n);
		if (rest.trim() !== "") fail(n, `text after a quoted string: ${rest.trim()}`);
		return value;
	}
	if (text.startsWith("[")) {
		if (!text.endsWith("]")) fail(n, "a flow sequence must close on its line");
		const inner = text.slice(1, -1).trim();
		const items: Yaml[] = [];
		let rest = inner;
		while (rest !== "") {
			let item: Yaml;
			if (rest.startsWith('"') || rest.startsWith("'")) {
				const q = parseQuoted(rest, n);
				item = q.value;
				rest = q.rest.trim();
			} else {
				const comma = rest.indexOf(",");
				const token = (comma === -1 ? rest : rest.slice(0, comma)).trim();
				if (token.startsWith("[")) fail(n, "nested flow sequences are not supported");
				item = plain(token, n);
				rest = comma === -1 ? "" : rest.slice(comma);
			}
			items.push(item);
			if (rest.startsWith(",")) {
				rest = rest.slice(1).trim();
				if (rest === "") fail(n, "trailing comma in a flow sequence");
			} else if (rest !== "") fail(n, `expected "," in a flow sequence, found ${rest}`);
		}
		return items;
	}
	return plain(text, n);
};

/** A `>` or `|` block scalar's lines: every following line blank or indented deeper than `parent`. */
const blockScalar = (lines: Line[], i: number, parent: number, header: string, n: number): [string, number] => {
	const m = /^([>|])([-+]?)$/.exec(header);
	if (m === null) return fail(n, `unsupported block scalar header ${header}`);
	const body: Array<Line | undefined> = [];
	let j = i;
	for (; j < lines.length; j++) {
		const line = lines[j]!;
		if (line.text.trim() === "") body.push(undefined);
		else if (line.indent > parent) body.push(line);
		else break;
	}
	while (body.length > 0 && body[body.length - 1] === undefined) body.pop();
	const first = body.find((l) => l !== undefined);
	const indent = first?.indent ?? parent + 1;
	const texts = body.map((l) => {
		if (l === undefined) return "";
		if (l.indent < indent) fail(l.n, "a block scalar's line is indented less than its first line");
		return " ".repeat(l.indent - indent) + l.text;
	});
	let value: string;
	if (m[1] === "|") value = texts.join("\n");
	else {
		value = "";
		for (const [k, t] of texts.entries()) {
			if (k === 0) value = t;
			else if (t === "") value += "\n";
			else value += value.endsWith("\n") || value === "" ? t : ` ${t}`;
		}
	}
	if (m[2] !== "-" && value !== "") value += "\n";
	return [value, j];
};

const nextSignificant = (lines: Line[], i: number): number => {
	while (i < lines.length && !significant(lines[i])) i++;
	return i;
};

const isItem = (text: string) => text === "-" || text.startsWith("- ");

/** The node at line `i` if it is indented at least `min`: a mapping or a sequence. */
const parseNode = (lines: Line[], i: number, min: number): [Yaml, number] => {
	i = nextSignificant(lines, i);
	const line = lines[i];
	if (line === undefined || line.indent < min) return [null, i];
	return isItem(line.text) ? parseSequence(lines, i, line.indent) : parseMapping(lines, i, line.indent);
};

/** A key's value: on its line, a block scalar, or a node below it (a sequence may sit at the key's indent). */
const parseValue = (lines: Line[], i: number, indent: number, rest: string, n: number): [Yaml, number] => {
	const value = stripComment(rest).trim();
	if (/^[>|][-+]?$/.test(value)) return blockScalar(lines, i + 1, indent, value, n);
	if (value !== "") return [parseScalar(value, n), i + 1];
	const j = nextSignificant(lines, i + 1);
	const below = lines[j];
	if (below !== undefined && below.indent === indent && isItem(below.text)) return parseSequence(lines, j, indent);
	if (below !== undefined && below.indent > indent) return parseNode(lines, j, indent + 1);
	return [null, i + 1];
};

const parseMapping = (lines: Line[], i: number, indent: number): [Yaml, number] => {
	const map: { [key: string]: Yaml } = {};
	for (;;) {
		i = nextSignificant(lines, i);
		const line = lines[i];
		if (line === undefined || line.indent < indent) break;
		if (line.indent > indent) fail(line.n, "unexpected indentation");
		if (isItem(line.text)) break;
		const m = KEY.exec(line.text);
		if (m === null) fail(line.n, `expected "key: value", found ${line.text}`);
		const key = m![1]!;
		if (Object.hasOwn(map, key)) fail(line.n, `duplicate key ${key}`);
		const [value, next] = parseValue(lines, i, indent, line.text.slice(m![0].length), line.n);
		map[key] = value;
		i = next;
	}
	return [map, i];
};

const parseSequence = (lines: Line[], i: number, indent: number): [Yaml, number] => {
	const items: Yaml[] = [];
	for (;;) {
		i = nextSignificant(lines, i);
		const line = lines[i];
		if (line === undefined || line.indent < indent) break;
		if (line.indent > indent) fail(line.n, "unexpected indentation");
		if (!isItem(line.text)) break;
		const after = line.text.slice(1);
		const pad = after.length - after.trimStart().length;
		const content = after.trimStart();
		if (stripComment(content) === "") {
			const [value, next] = parseNode(lines, i + 1, indent + 1);
			items.push(value);
			i = next;
		} else if (KEY.test(content)) {
			// `- key: value`: a mapping whose keys align with the first one's column.
			lines[i] = { n: line.n, indent: indent + 1 + pad, text: content };
			const [value, next] = parseMapping(lines, i, indent + 1 + pad);
			items.push(value);
			i = next;
		} else {
			items.push(parseScalar(stripComment(content), line.n));
			i += 1;
		}
	}
	return [items, i];
};

/** Parses the YAML subset; `firstLine` numbers the lines (the block's line in the issue body). */
export const parseYaml = (source: string, firstLine = 1): Yaml => {
	const lines: Line[] = source.split("\n").map((raw, k) => {
		const lead = /^[ \t]*/.exec(raw)![0];
		if (lead.includes("\t")) fail(firstLine + k, "tabs may not indent");
		return { n: firstLine + k, indent: lead.length, text: raw.slice(lead.length).trimEnd() };
	});
	const start = nextSignificant(lines, 0);
	if (start >= lines.length) return null;
	const [value, end] = parseNode(lines, start, 0);
	const left = nextSignificant(lines, end);
	if (left < lines.length) fail(lines[left]!.n, `unexpected ${lines[left]!.text}`);
	return value;
};

// ── The block in an issue body ───────────────────────────────────────────────────────────────

export type BlockSource = { yaml: string; line: number };

/** The fenced `yaml` blocks of a Markdown body whose first key is `criteria:`. */
export const findBlocks = (markdown: string): BlockSource[] => {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const blocks: BlockSource[] = [];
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
		const first = body.find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
		if (/^(ya?ml)$/i.test(open[2]!) && first !== undefined && /^criteria:(\s|$)/.test(first)) {
			blocks.push({ yaml: body.join("\n"), line: i + 2 });
		}
		i = j;
	}
	return blocks;
};

// ── The schema ───────────────────────────────────────────────────────────────────────────────

export type NamedTest = { id: string; file: string; name: string; asserts: string };
export type Retire = { file: string; name?: string; matching?: RegExp; reason: string };
export type Artifact =
	| { kind: "protocol_version"; version: number; why?: string }
	| { kind: "changeset"; packages: string[]; why?: string }
	| { kind: "api_report"; mode: "additive" | "unchanged"; why?: string }
	| { kind: "file"; path: string; matches: RegExp; section?: string; isNew: boolean; why?: string };

export type Criteria = {
	version: 1;
	issue: number;
	riskFloor?: "low" | "medium" | "high";
	failToPass: NamedTest[];
	guards: NamedTest[];
	passToPass: "all";
	retire: Retire[];
	laws: string[];
	checks: string[];
	artifacts: Artifact[];
	scope: string[];
	outOfScope: string[];
	exit?: string;
	/** SHA-256 of the block's text, so a reviewer can tell the approved block from an edited one. */
	digest: string;
};

const TOP_KEYS = [
	"criteria",
	"issue",
	"risk_floor",
	"fail_to_pass",
	"guards",
	"pass_to_pass",
	"retire",
	"laws",
	"checks",
	"artifacts",
	"scope",
	"out_of_scope",
	"exit",
];

const isMap = (v: Yaml | undefined): v is { [key: string]: Yaml } =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** Validates a parsed block; every problem is collected, then thrown together. */
export const toCriteria = (value: Yaml, issue: number, digest: string): Criteria => {
	const errors: string[] = [];
	const err = (where: string, message: string) => errors.push(`${where}: ${message}`);
	if (!isMap(value)) throw new CriteriaError("the block is not a mapping");
	for (const key of Object.keys(value)) if (!TOP_KEYS.includes(key)) err(key, "unknown key");

	const str = (v: Yaml | undefined, where: string, required = true): string | undefined => {
		if (v === undefined || v === null) {
			if (required) err(where, "missing");
			return undefined;
		}
		if (typeof v !== "string" || v.trim() === "") {
			err(where, "must be a non-empty string");
			return undefined;
		}
		return v.trim();
	};
	const list = (v: Yaml | undefined, where: string, required = false): Yaml[] => {
		if (v === undefined || v === null) {
			if (required) err(where, "missing");
			return [];
		}
		if (!Array.isArray(v)) {
			err(where, "must be a list");
			return [];
		}
		return v;
	};
	const strings = (v: Yaml | undefined, where: string, required = false): string[] =>
		list(v, where, required).flatMap((item, k) => str(item, `${where}[${k}]`) ?? []);
	const keysOnly = (m: { [key: string]: Yaml }, allowed: string[], where: string) => {
		for (const key of Object.keys(m)) if (!allowed.includes(key)) err(`${where}.${key}`, "unknown key");
	};
	const regex = (v: Yaml | undefined, where: string): RegExp | undefined => {
		const source = str(v, where);
		if (source === undefined) return undefined;
		try {
			return new RegExp(source, "m");
		} catch (e) {
			err(where, `not a regular expression (${(e as Error).message})`);
			return undefined;
		}
	};

	if (value.criteria !== 1) err("criteria", "must be 1 (this script reads schema version 1)");
	if (value.issue !== issue) err("issue", `must be ${issue}, the issue the block is on`);
	const riskFloor = value.risk_floor;
	if (riskFloor !== undefined && riskFloor !== "low" && riskFloor !== "medium" && riskFloor !== "high") {
		err("risk_floor", "must be low, medium or high");
	}

	const ids = new Set<string>();
	const named = new Set<string>();
	const tests = (key: "fail_to_pass" | "guards"): NamedTest[] =>
		list(value[key], key).flatMap((item, k) => {
			const where = `${key}[${k}]`;
			if (!isMap(item)) {
				err(where, "must be a mapping with id, file, name and asserts");
				return [];
			}
			keysOnly(item, ["id", "file", "name", "asserts"], where);
			const id = str(item.id, `${where}.id`);
			const file = str(item.file, `${where}.file`);
			const name = str(item.name, `${where}.name`);
			const asserts = str(item.asserts, `${where}.asserts`);
			if (id !== undefined) {
				if (!/^[A-Z]\d+$/.test(id)) err(`${where}.id`, "must be a letter and a number, such as C1 or G1");
				if (ids.has(id)) err(`${where}.id`, `duplicate id ${id}`);
				ids.add(id);
			}
			if (file !== undefined && !/\.test\.[cm]?[jt]sx?$/.test(file)) err(`${where}.file`, "must be a test file");
			if (name !== undefined && !name.startsWith(`#${issue}: `)) {
				err(`${where}.name`, `must start with "#${issue}: " (the issue it proves)`);
			}
			if (file !== undefined && name !== undefined) {
				if (named.has(`${file}\0${name}`)) err(where, "names the same test twice");
				named.add(`${file}\0${name}`);
			}
			return id === undefined || file === undefined || name === undefined || asserts === undefined
				? []
				: [{ id, file, name, asserts }];
		});
	const failToPass = tests("fail_to_pass");
	const guards = tests("guards");

	if (value.pass_to_pass !== "all") err("pass_to_pass", 'must be "all" (the only form schema version 1 knows)');

	const retire = list(value.retire, "retire").flatMap((item, k): Retire[] => {
		const where = `retire[${k}]`;
		if (!isMap(item)) {
			err(where, "must be a mapping with file, name or matching, and reason");
			return [];
		}
		keysOnly(item, ["file", "name", "matching", "reason"], where);
		const file = str(item.file, `${where}.file`);
		const reason = str(item.reason, `${where}.reason`);
		const name = str(item.name, `${where}.name`, false);
		const matching = item.matching === undefined ? undefined : regex(item.matching, `${where}.matching`);
		if ((name === undefined) === (item.matching === undefined)) err(where, "needs exactly one of name and matching");
		return file === undefined || reason === undefined ? [] : [{ file, reason, ...(name === undefined ? {} : { name }), ...(matching === undefined ? {} : { matching }) }];
	});

	const artifacts = list(value.artifacts, "artifacts").flatMap((item, k): Artifact[] => {
		const where = `artifacts[${k}]`;
		if (!isMap(item)) {
			err(where, "must be a mapping");
			return [];
		}
		const why = str(item.why, `${where}.why`, false);
		const w = why === undefined ? {} : { why };
		if ("protocol_version" in item) {
			keysOnly(item, ["protocol_version", "why"], where);
			const v = item.protocol_version;
			if (typeof v !== "number" || v < 1) {
				err(`${where}.protocol_version`, "must be a positive integer");
				return [];
			}
			return [{ kind: "protocol_version", version: v, ...w }];
		}
		if ("changeset" in item) {
			keysOnly(item, ["changeset", "why"], where);
			const packages = strings(item.changeset, `${where}.changeset`, true);
			if (packages.length === 0) err(`${where}.changeset`, "names no package");
			return [{ kind: "changeset", packages, ...w }];
		}
		if ("api_report" in item) {
			keysOnly(item, ["api_report", "why"], where);
			const mode = item.api_report;
			if (mode !== "additive" && mode !== "unchanged") {
				err(`${where}.api_report`, "must be additive or unchanged");
				return [];
			}
			return [{ kind: "api_report", mode, ...w }];
		}
		if ("file" in item) {
			keysOnly(item, ["file", "matches", "section", "new", "why"], where);
			const path = str(item.file, `${where}.file`);
			const matches = regex(item.matches, `${where}.matches`);
			const section = str(item.section, `${where}.section`, false);
			if (item.new !== undefined && typeof item.new !== "boolean") err(`${where}.new`, "must be true or false");
			return path === undefined || matches === undefined
				? []
				: [{ kind: "file", path, matches, isNew: item.new !== false, ...(section === undefined ? {} : { section }), ...w }];
		}
		err(where, "must start with protocol_version, changeset, api_report or file");
		return [];
	});

	const scope = strings(value.scope, "scope", true);
	if (Array.isArray(value.scope) && scope.length === 0) err("scope", "names no path");
	const exit = str(value.exit, "exit", false);
	const criteria: Criteria = {
		version: 1,
		issue,
		...(riskFloor === "low" || riskFloor === "medium" || riskFloor === "high" ? { riskFloor } : {}),
		failToPass,
		guards,
		passToPass: "all",
		retire,
		laws: strings(value.laws, "laws"),
		checks: strings(value.checks, "checks"),
		artifacts,
		scope,
		outOfScope: strings(value.out_of_scope, "out_of_scope"),
		...(exit === undefined ? {} : { exit }),
		digest,
	};
	if (errors.length > 0) throw new CriteriaError(errors.join("\n"));
	return criteria;
};

export type IssueCriteria =
	| { issue: number; kind: "none" }
	| { issue: number; kind: "error"; error: string }
	| { issue: number; kind: "criteria"; criteria: Criteria };

/** The criteria of one issue from its body: none, one block, or an error (two blocks, or a bad one). */
export const criteriaOf = (issue: number, body: string): IssueCriteria => {
	const blocks = findBlocks(body);
	if (blocks.length === 0) return { issue, kind: "none" };
	if (blocks.length > 1) {
		return { issue, kind: "error", error: `${blocks.length} criteria blocks (lines ${blocks.map((b) => b.line).join(", ")}); an issue has one` };
	}
	const { yaml, line } = blocks[0]!;
	try {
		const digest = createHash("sha256").update(yaml).digest("hex").slice(0, 16);
		return { issue, kind: "criteria", criteria: toCriteria(parseYaml(yaml, line), issue, digest) };
	} catch (e) {
		if (e instanceof CriteriaError) return { issue, kind: "error", error: e.message };
		throw e;
	}
};

// ── The pull request's body ──────────────────────────────────────────────────────────────────

/** Issues the body closes with GitHub's keywords, in this repository (`owner/repo#n` only when it is `repo`). */
export const closedIssues = (body: string, repo?: string): number[] => {
	const found = new Set<number>();
	const keyword = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi;
	for (const m of body.matchAll(keyword)) {
		if (m[1] !== undefined && (repo === undefined || m[1].toLowerCase() !== repo.toLowerCase())) continue;
		found.add(Number(m[2]));
	}
	return [...found];
};

/** Issues the body writes criteria tests for (`Criteria for #n`). */
export const criteriaPrIssues = (body: string): number[] => [
	...new Set([...body.matchAll(/\bcriteria\s+for\s+#(\d+)\b/gi)].map((m) => Number(m[1]))),
];

// ── Test calls in a test file's source ──────────────────────────────────────────────────────

/**
 * Marks which characters of a TypeScript source are code (1), not inside a comment, string or template text
 * (0). Regular expression literals are told from division by the token before the slash.
 */
export const codeMask = (src: string): Uint8Array => {
	const mask = new Uint8Array(src.length);
	// A stack of brace depths: a template literal's `${` pushes, its closing `}` pops back into the template.
	const templates: number[] = [];
	let depth = 0;
	let prev = ""; // the last significant code character
	let i = 0;
	const regexMayStart = () => prev === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || /\b(return|typeof|case|in|of)$/.test(src.slice(Math.max(0, i - 7), i).trimEnd());
	const template = () => {
		// i is just past a backtick or a closing `}` of an expression; scan template text.
		while (i < src.length) {
			const c = src[i]!;
			if (c === "\\") i += 2;
			else if (c === "`") {
				i++;
				return;
			} else if (c === "$" && src[i + 1] === "{") {
				i += 2;
				templates.push(depth);
				depth++;
				prev = "{";
				return;
			} else i++;
		}
	};
	while (i < src.length) {
		const c = src[i]!;
		if (c === "/" && src[i + 1] === "/") {
			while (i < src.length && src[i] !== "\n") i++;
		} else if (c === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end === -1 ? src.length : end + 2;
		} else if (c === '"' || c === "'") {
			i++;
			while (i < src.length && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
			i++;
			prev = c;
		} else if (c === "`") {
			i++;
			template();
			prev = "`";
		} else if (c === "/" && regexMayStart()) {
			i++;
			let inClass = false;
			while (i < src.length && src[i] !== "\n") {
				if (src[i] === "\\") i++;
				else if (src[i] === "[") inClass = true;
				else if (src[i] === "]") inClass = false;
				else if (src[i] === "/" && !inClass) break;
				i++;
			}
			i++;
			while (/[a-z]/i.test(src[i] ?? "")) i++;
			prev = "/";
		} else if (c === "}" && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
			templates.pop();
			depth--;
			i++;
			template();
			prev = "`";
		} else {
			mask[i] = 1;
			if (c === "{") depth++;
			else if (c === "}") depth--;
			if (!/\s/.test(c)) prev = c;
			i++;
		}
	}
	return mask;
};

export type TestCall = {
	/** The chain between `it`/`test` and the call: `["effect", "fails"]` for `it.effect.fails(`. */
	modifiers: string[];
	title: string;
	line: number;
	/** From the opening parenthesis to the closing one: the title and the body. */
	args: string;
};

const decodeLiteral = (literal: string): string | undefined => {
	const q = literal[0];
	const inner = literal.slice(1, -1);
	if (q === "`") return inner.includes("${") ? undefined : inner.replace(/\\(.)/g, "$1");
	if (q === '"') return JSON.parse(literal) as string;
	return JSON.parse(`"${inner.replace(/\\'/g, "'").replace(/"/g, '\\"')}"`) as string;
};

/** Every direct `it…(`/`test…(` call whose first argument is a string literal (no interpolation). */
export const findTestCalls = (src: string): TestCall[] => {
	const mask = codeMask(src);
	const calls: TestCall[] = [];
	const head = /(?<![\w.$])(?:it|test)((?:\s*\.\s*[A-Za-z]+)*)\s*\(\s*/g;
	for (const m of src.matchAll(head)) {
		const start = m.index;
		if (mask[start] !== 1) continue;
		const open = src.indexOf("(", start);
		const litStart = start + m[0].length;
		const q = src[litStart];
		if (q !== '"' && q !== "'" && q !== "`") continue;
		let k = litStart + 1;
		while (k < src.length && src[k] !== q) k += src[k] === "\\" ? 2 : 1;
		let title: string | undefined;
		try {
			title = decodeLiteral(src.slice(litStart, k + 1));
		} catch {
			continue;
		}
		if (title === undefined) continue;
		// The matching closing parenthesis, counting code characters only.
		let depth = 0;
		let close = -1;
		for (let p = open; p < src.length; p++) {
			if (mask[p] !== 1) continue;
			if (src[p] === "(") depth++;
			else if (src[p] === ")" && --depth === 0) {
				close = p;
				break;
			}
		}
		if (close === -1) continue;
		calls.push({
			modifiers: m[1]!.split(".").map((s) => s.trim()).filter((s) => s !== ""),
			title,
			line: src.slice(0, start).split("\n").length,
			args: src.slice(open, close + 1),
		});
	}
	return calls;
};

/** Modifiers that keep a test from running as an ordinary test. */
const NOT_PLAIN = ["fails", "skip", "todo", "only", "skipIf", "runIf", "each", "for", "fixme"];

const sameArgs = (a: string, b: string) => a.replace(/\s+/g, " ") === b.replace(/\s+/g, " ");

/**
 * A criteria test's mark on a statement that uses an API not built yet, one line of its own:
 * `// @ts-expect-error #n: not built yet`. It keeps `pnpm typecheck` green while the test is `.fails`; the
 * implementation PR for #n removes it with `.fails`.
 */
const MARKER = /^[ \t]*\/\/[ \t]*@ts-expect-error[ \t]+#(\d+):[ \t]*not built yet[ \t]*$/gm;

/** The issue numbers of the markers in a source text, one per marker line. */
export const markersIn = (text: string): number[] => [...text.matchAll(MARKER)].map((m) => Number(m[1]));

/** The text without its marker lines for `issue`. */
const withoutMarkers = (text: string, issue: number) =>
	text.replace(MARKER, (line, n: string) => (Number(n) === issue ? "" : line));

// ── Results of a test run ────────────────────────────────────────────────────────────────────

export type TestResult = { file: string; fullName: string; title: string; status: string };
export type Results = { tests: TestResult[]; crashed: string[] };

type VitestJson = {
	testResults: Array<{ name: string; assertionResults: Array<{ fullName: string; title: string; status: string }> }>;
};

/** vitest's JSON reporter output as results, files relative to `root`. */
export const fromVitest = (json: VitestJson, root: string): TestResult[] =>
	json.testResults.flatMap((file) =>
		file.assertionResults.map((t) => ({
			file: relative(root, file.name).split("\\").join("/"),
			fullName: t.fullName,
			title: t.title,
			status: t.status,
		})),
	);

// ── Decisions ────────────────────────────────────────────────────────────────────────────────

export type Change = { status: string; path: string };

/** What `check` reads of the repository: files at the two refs and the diff between them. */
export type RepoView = {
	base: (path: string) => string | undefined;
	head: (path: string) => string | undefined;
	changed: Change[];
};

export type Row = { check: string; subject: string; verdict: "pass" | "fail" | "note"; detail: string };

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

const isTestPath = (path: string) => /(^|\/)test\//.test(path) || /\.test\.[cm]?[jt]sx?$/.test(path);

export const SYNC_PROTOCOL = "packages/sync/src/protocol/SyncProtocol.ts";
export const SYNC_SPEC = "docs/spec/sync-protocol.md";

/** The text of the section whose heading line starts with `heading`, up to the next heading of its level or above. */
export const sectionOf = (markdown: string, heading: string): string | undefined => {
	const lines = markdown.split("\n");
	const start = lines.findIndex((l) => l.startsWith(heading));
	if (start === -1) return undefined;
	const level = /^#+/.exec(lines[start]!)?.[0].length ?? 6;
	let end = start + 1;
	while (end < lines.length && !(/^#+\s/.test(lines[end]!) && /^#+/.exec(lines[end]!)![0].length <= level)) end++;
	return lines.slice(start, end).join("\n");
};

/** The package names a changeset's front matter bumps. */
export const changesetPackages = (text: string): string[] => {
	const m = /^---\n([\s\S]*?)\n---/.exec(text.replace(/\r\n?/g, "\n"));
	if (m === null) return [];
	return m[1]!
		.split("\n")
		.map((l) => /^\s*["']?([^"':]+)["']?\s*:/.exec(l)?.[1]?.trim())
		.filter((n): n is string => n !== undefined);
};

/** The exported names an API report lists (its table's first column). */
export const reportNames = (text: string): Set<string> =>
	new Set([...text.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]!));

const key = (file: string, fullName: string) => `${file}\0${fullName}`;

const tally = (results: Results) => {
	const by = new Map<string, TestResult[]>();
	for (const t of results.tests) {
		const k = key(t.file, t.fullName);
		by.set(k, [...(by.get(k) ?? []), t]);
	}
	return by;
};

export type Mode = "implementation" | "criteria";

export type DecideInput = {
	mode: Mode;
	criteria: Criteria;
	repo: RepoView;
	baseResults: Results;
	headResults: Results;
};

/** Every check of one issue's criteria on one pull request, as rows. */
export const decide = ({ mode, criteria, repo, baseResults, headResults }: DecideInput): Row[] => {
	const rows: Row[] = [];
	const row = (check: string, subject: string, verdict: Row["verdict"], detail: string) =>
		rows.push({ check, subject, verdict, detail });
	const changedPaths = new Set(repo.changed.map((c) => c.path));

	const callsAt = (at: "base" | "head", file: string, name: string) => {
		const src = repo[at](file);
		return src === undefined ? undefined : findTestCalls(src).filter((c) => c.title === name);
	};
	const statusAt = (results: Results, file: string, name: string) => {
		const found = results.tests.filter((t) => t.file === file && t.title === name);
		return found.length === 1 ? found[0]!.status : found.length === 0 ? undefined : "ambiguous";
	};
	const subject = (t: NamedTest) => `${t.id} ${t.file}: "${t.name}"`;

	/** The one call of `t` at `at`, or a failure row and undefined. */
	const oneCall = (t: NamedTest, at: "base" | "head", check: string, missing: string): TestCall | undefined => {
		const calls = callsAt(at, t.file, t.name);
		if (calls === undefined || calls.length === 0) {
			row(check, subject(t), "fail", calls === undefined ? `${t.file} does not exist at the ${at}; ${missing}` : missing);
			return undefined;
		}
		if (calls.length > 1) {
			row(check, subject(t), "fail", `${calls.length} tests with this name at the ${at} (lines ${calls.map((c) => c.line).join(", ")})`);
			return undefined;
		}
		return calls[0];
	};
	const blocking = (call: TestCall, allowed: string[] = []) => call.modifiers.filter((m) => NOT_PLAIN.includes(m) && !allowed.includes(m));

	// Fail-to-pass tests.
	for (const t of criteria.failToPass) {
		const check = "fail-to-pass";
		if (mode === "criteria") {
			const head = oneCall(t, "head", check, "missing: the criteria PR adds it as it.effect.fails(…) (or it.fails)");
			if (head === undefined) continue;
			const bad = blocking(head, ["fails"]);
			const status = statusAt(headResults, t.file, t.name);
			const foreign = markersIn(head.args).filter((n) => n !== criteria.issue);
			if (foreign.length > 0) row(check, subject(t), "fail", `a not-built-yet marker for #${foreign.join(", #")}: a criteria test marks only #${criteria.issue}'s missing API`);
			else if (!head.modifiers.includes("fails")) row(check, subject(t), "fail", `not marked .fails (line ${head.line}): a criteria PR adds it as .fails, so main stays green`);
			else if (bad.length > 0) row(check, subject(t), "fail", `.${bad.join(", .")} (line ${head.line}): it must run`);
			else if (status === undefined) row(check, subject(t), "fail", "did not run (no result for it)");
			else if (status === "failed") row(check, subject(t), "fail", "its body passes on today's code, so it is not a fail-to-pass test");
			else if (status !== "passed") row(check, subject(t), "fail", `${status} at the head`);
			else row(check, subject(t), "pass", "added as .fails; its body fails on today's code");
			if (callsAt("base", t.file, t.name)?.length) row(check, subject(t), "note", "already on the base");
			continue;
		}
		const base = oneCall(t, "base", check, "not on the base: the criteria tests land first, in a criteria PR (as .fails)");
		const head = oneCall(t, "head", check, "missing at the head");
		if (base === undefined || head === undefined) continue;
		const baseStatus = statusAt(baseResults, t.file, t.name);
		const headStatus = statusAt(headResults, t.file, t.name);
		const bad = blocking(head);
		const baseMarkers = markersIn(base.args);
		const headMarkers = markersIn(head.args);
		const foreign = [...new Set([...baseMarkers, ...headMarkers])].filter((n) => n !== criteria.issue);
		const removed = baseMarkers.length - headMarkers.length;
		if (!base.modifiers.includes("fails")) {
			row(check, subject(t), "fail", baseStatus === "passed"
				? "passes on the base (it is there without .fails), so it never was a fail-to-pass test"
				: `on the base without .fails (${baseStatus ?? "no result"} there)`);
		} else if (baseStatus !== "passed") {
			row(check, subject(t), "fail", baseStatus === "failed"
				? "its body passes on the base (the .fails test fails there), so it never was a fail-to-pass test"
				: `${baseStatus ?? "no result"} on the base`);
		} else if (foreign.length > 0) {
			row(check, subject(t), "fail", `a not-built-yet marker for #${foreign.join(", #")}: a criteria test marks only its own issue's missing API`);
		} else if (headMarkers.length > baseMarkers.length) {
			row(check, subject(t), "fail", "adds a not-built-yet marker: only a criteria PR adds one");
		} else if (headMarkers.length > 0) {
			row(check, subject(t), "fail", `${headMarkers.length} not-built-yet marker(s) left at the head: the implementation builds the API, so they go with .fails`);
		} else if (bad.length > 0) {
			row(check, subject(t), "fail", !bad.includes("fails")
				? `.${bad.join(", .")} at the head (line ${head.line})`
				: removed > 0
					? `its not-built-yet marker is removed but it is still .fails at the head (line ${head.line}): the API exists now, so the test must run for real`
					: `still .fails at the head (line ${head.line})`);
		} else if (headStatus !== "passed") {
			row(check, subject(t), "fail", `${headStatus ?? "no result"} at the head`);
		} else if (base.modifiers.filter((m) => m !== "fails").join(".") !== head.modifiers.join(".") || !sameArgs(withoutMarkers(base.args, criteria.issue), head.args)) {
			row(check, subject(t), "fail", "the test changed beyond removing .fails and its not-built-yet markers");
		} else {
			row(check, subject(t), "pass", removed > 0
				? `fails on the base, passes at the head; only .fails and ${removed} not-built-yet marker(s) removed`
				: "fails on the base, passes at the head; only .fails removed");
		}
	}

	// Guards: pass on the base and at the head, unchanged.
	for (const t of criteria.guards) {
		const check = "guard";
		const head = oneCall(t, "head", check, "missing at the head");
		if (head === undefined) continue;
		const headStatus = statusAt(headResults, t.file, t.name);
		const bad = blocking(head);
		if (bad.length > 0) {
			row(check, subject(t), "fail", `.${bad.join(", .")} at the head (line ${head.line}): a guard is an ordinary test`);
			continue;
		}
		if (markersIn(head.args).length > 0) {
			row(check, subject(t), "fail", "a not-built-yet marker in a guard: a guard passes today, so it uses no missing API");
			continue;
		}
		if (headStatus !== "passed") {
			row(check, subject(t), "fail", `${headStatus ?? "no result"} at the head`);
			continue;
		}
		if (mode === "criteria") {
			row(check, subject(t), "pass", "added; passes on today's code");
			continue;
		}
		const base = oneCall(t, "base", check, "not on the base: guards land in the criteria PR");
		if (base === undefined) continue;
		if (statusAt(baseResults, t.file, t.name) !== "passed") row(check, subject(t), "fail", "does not pass on the base");
		else if (base.modifiers.join(".") !== head.modifiers.join(".") || !sameArgs(base.args, head.args)) row(check, subject(t), "fail", "the test changed");
		else row(check, subject(t), "pass", "passes on the base and at the head, unchanged");
	}

	// Not-built-yet markers for this issue outside its fail-to-pass tests (a criteria PR), or anywhere (the
	// implementation PR), in the changed test files; and markers naming another issue, added anywhere in them.
	for (const path of changedPaths) {
		if (!isTestPath(path)) continue;
		const head = repo.head(path);
		if (head === undefined) continue;
		const all = markersIn(head).filter((n) => n === criteria.issue).length;
		const inside = mode === "criteria"
			? criteria.failToPass
					.filter((t) => t.file === path)
					.flatMap((t) => findTestCalls(head).filter((c) => c.title === t.name))
					.reduce((sum, c) => sum + markersIn(c.args).filter((n) => n === criteria.issue).length, 0)
			: 0;
		if (all > inside) {
			row("markers", path, "fail", mode === "criteria"
				? `${all - inside} not-built-yet marker(s) for #${criteria.issue} outside its fail-to-pass tests`
				: `${all} not-built-yet marker(s) for #${criteria.issue} at the head: the implementation removes them all`);
		}
		// A marker naming another issue is never added by this pull request, anywhere in the file. Removing one is
		// allowed: a PR that builds an API another issue's criteria test marks must drop that marker (TypeScript
		// fails an unused @ts-expect-error), and the test stays .fails (review checks the diff is that line alone).
		// Counted per issue and per test (and outside any test), so a swapped number or a moved marker is caught too.
		const others = (text: string | undefined): Map<string, number> => {
			const counts = new Map<string, number>();
			if (text === undefined) return counts;
			const add = (key: string, by: number) => counts.set(key, (counts.get(key) ?? 0) + by);
			const inTests = new Map<number, number>();
			for (const c of findTestCalls(text)) {
				for (const n of markersIn(c.args)) {
					if (n === criteria.issue) continue;
					add(`#${n} in "${c.title}"`, 1);
					inTests.set(n, (inTests.get(n) ?? 0) + 1);
				}
			}
			const all = new Map<number, number>();
			for (const n of markersIn(text)) if (n !== criteria.issue) all.set(n, (all.get(n) ?? 0) + 1);
			for (const [n, k] of all) if (k > (inTests.get(n) ?? 0)) add(`#${n} outside any test`, k - (inTests.get(n) ?? 0));
			return counts;
		};
		const before = others(repo.base(path));
		const added = [...others(head)].filter(([key, k]) => k > (before.get(key) ?? 0)).map(([key]) => key);
		if (added.length > 0) row("markers", path, "fail", `adds not-built-yet marker(s) naming another issue (${added.join("; ")}): a pull request marks only #${criteria.issue}'s missing API`);
	}

	// Pass-to-pass: no test of the base lost.
	const check = "pass-to-pass";
	const retiredBy = (file: string, fullName: string, title: string) =>
		mode === "implementation"
			? criteria.retire.find((r) => r.file === file && (r.name === undefined ? r.matching!.test(fullName) : r.name === title || r.name === fullName))
			: undefined;
	if (headResults.crashed.length > 0) row(check, headResults.crashed.join(", "), "fail", "the suite did not report at the head");
	if (baseResults.crashed.length > 0) row(check, baseResults.crashed.join(", "), "fail", "the suite did not report on the base, so nothing can be compared");
	const baseBy = tally(baseResults);
	const headBy = tally(headResults);
	let compared = 0;
	let lost = 0;
	for (const [k, baseTests] of baseBy) {
		const { file, fullName, title } = baseTests[0]!;
		compared += baseTests.length;
		const headTests = headBy.get(k) ?? [];
		const passedAt = (ts: TestResult[]) => ts.filter((t) => t.status === "passed").length;
		let problem: string | undefined;
		if (headTests.length < baseTests.length) problem = headTests.length === 0 ? "disappeared" : `${baseTests.length - headTests.length} of ${baseTests.length} with this name disappeared`;
		else if (passedAt(headTests) < passedAt(baseTests)) {
			const now = headTests.find((t) => t.status !== "passed")!.status;
			problem = now === "failed" ? "passes on the base, fails at the head" : `passes on the base, ${now} at the head`;
		}
		if (problem === undefined) continue;
		const retired = retiredBy(file, fullName, title);
		if (retired !== undefined) {
			row(check, `${file}: "${fullName}"`, "note", `${problem}; retired by the block: ${retired.reason}`);
			continue;
		}
		lost++;
		row(check, `${file}: "${fullName}"`, "fail", problem);
	}
	// A test of the base made `.fails` still reports "passed": read the changed test files' sources.
	for (const path of changedPaths) {
		if (!/\.test\.[cm]?[jt]sx?$/.test(path)) continue;
		const base = repo.base(path);
		const head = repo.head(path);
		if (base === undefined || head === undefined) continue;
		const plainAtBase = new Set(findTestCalls(base).filter((c) => !c.modifiers.includes("fails")).map((c) => c.title));
		for (const call of findTestCalls(head)) {
			if (call.modifiers.includes("fails") && plainAtBase.has(call.title)) {
				lost++;
				row(check, `${path}: "${call.title}"`, "fail", `made .fails at the head (line ${call.line})`);
			}
		}
	}
	if (lost === 0) row(check, "all", "pass", `${compared} test results of the base compared: none lost`);

	// Laws: listed suites unchanged.
	for (const law of criteria.laws) {
		if (changedPaths.has(law)) row("laws", law, "fail", "changed: a law suite must stay as it is on the base");
		else if (repo.head(law) === undefined) row("laws", law, "fail", "does not exist at the head");
		else row("laws", law, "pass", "unchanged");
	}

	// Scope.
	const scope = criteria.scope.map(globToRegExp);
	const outside = repo.changed.filter((c) => !scope.some((g) => g.test(c.path)));
	const notTests = mode === "criteria" ? repo.changed.filter((c) => !isTestPath(c.path)) : [];
	if (outside.length > 0) row("scope", outside.map((c) => c.path).join(", "), "fail", "outside the block's scope");
	if (notTests.length > 0) row("scope", notTests.map((c) => c.path).join(", "), "fail", "a criteria PR changes test files only");
	if (outside.length === 0 && notTests.length === 0) {
		row("scope", `${repo.changed.length} paths`, "pass", mode === "criteria" ? "test files, within scope" : "within scope");
	}

	// Checks: names of the root's scripts, run by CI's other jobs.
	const scripts = (() => {
		try {
			return Object.keys((JSON.parse(repo.base("package.json") ?? "{}") as { scripts?: object }).scripts ?? {});
		} catch {
			return [];
		}
	})();
	for (const name of criteria.checks) {
		if (!scripts.includes(name)) row("checks", name, "fail", "not a script of the root package.json on the base");
	}
	if (criteria.checks.length > 0 && criteria.checks.every((n) => scripts.includes(n))) {
		row("checks", criteria.checks.join(", "), "note", "run by CI's other jobs, not here");
	}

	// Artefacts, for the pull request that closes the issue.
	if (mode === "implementation") {
		for (const a of criteria.artifacts) rows.push(...artifact(a, criteria.issue, repo));
	}
	return rows;
};

const artifact = (a: Artifact, issue: number, repo: RepoView): Row[] => {
	const out: Row[] = [];
	const r = (subject: string, ok: boolean, detail: string) =>
		out.push({ check: "artefact", subject, verdict: ok ? "pass" : "fail", detail: a.why === undefined ? detail : `${detail} (${a.why})` });
	switch (a.kind) {
		case "protocol_version": {
			const n = a.version;
			const src = repo.head(SYNC_PROTOCOL) ?? "";
			const current = /export const PROTOCOL_VERSION = (\d+)/.exec(src)?.[1];
			const minimum = /export const MINIMUM_PROTOCOL_VERSION = (\d+)/.exec(src)?.[1];
			r(`PROTOCOL_VERSION = ${n}`, current === String(n), `${SYNC_PROTOCOL} declares ${current ?? "none"}`);
			r(`MINIMUM_PROTOCOL_VERSION = ${n - 1}`, minimum === String(n - 1), `${minimum ?? "none"}: the hub answers the current and the previous version (DR-21)`);
			const spec = repo.head(SYNC_SPEC) ?? "";
			r(`${SYNC_SPEC} §3 names version ${n}`, spec.includes(`The protocol version of this document is **${n}**`), "\"The protocol version of this document is **N**\"");
			const history = sectionOf(spec, "## 12.") ?? "";
			const rowLine = history.split("\n").find((l) => l.startsWith(`| ${n} |`));
			r(`${SYNC_SPEC} §12 has a version ${n} row naming #${issue}`, rowLine !== undefined && rowLine.includes(`#${issue}`), rowLine === undefined ? "no row" : rowLine.includes(`#${issue}`) ? "row found" : `the row does not name #${issue}`);
			break;
		}
		case "changeset": {
			const added = repo.changed.filter((c) => c.status === "A" && /^\.changeset\/[^/]+\.md$/.test(c.path) && c.path !== ".changeset/README.md");
			const named = new Set(added.flatMap((c) => changesetPackages(repo.head(c.path) ?? "")));
			for (const p of a.packages) r(`changeset for ${p}`, named.has(p), added.length === 0 ? "no changeset added" : `added: ${added.map((c) => c.path).join(", ")}`);
			break;
		}
		case "api_report": {
			const reports = repo.changed.filter((c) => /^api\/[^/]+\.api\.md$/.test(c.path));
			if (a.mode === "unchanged") {
				r("API reports unchanged", reports.length === 0, reports.length === 0 ? "no api/*.api.md changed" : reports.map((c) => c.path).join(", "));
				break;
			}
			const removed: string[] = [];
			for (const c of reports) {
				const before = reportNames(repo.base(c.path) ?? "");
				const after = reportNames(repo.head(c.path) ?? "");
				for (const name of before) if (!after.has(name)) removed.push(`${c.path}: ${name}`);
			}
			r("API reports change additively", removed.length === 0, removed.length === 0 ? `${reports.length} changed, nothing removed` : `removed: ${removed.join(", ")}`);
			break;
		}
		case "file": {
			const subject = `${a.path}${a.section === undefined ? "" : ` (${a.section})`} matches /${a.matches.source}/`;
			const text = (at: "base" | "head") => {
				const whole = repo[at](a.path);
				return whole === undefined ? undefined : a.section === undefined ? whole : sectionOf(whole, a.section);
			};
			const head = text("head");
			if (head === undefined) r(subject, false, a.section === undefined ? "the file does not exist at the head" : "no such section at the head");
			else if (!a.matches.test(head)) r(subject, false, "no match at the head");
			else if (a.isNew && a.matches.test(text("base") ?? "")) r(subject, false, "already matches on the base, so it proves nothing (new: false if that is meant)");
			else r(subject, true, a.isNew ? "matches at the head, not on the base" : "matches at the head");
			break;
		}
	}
	return out;
};

// ── Report ───────────────────────────────────────────────────────────────────────────────────

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export const table = (rows: Row[]): string =>
	[
		"| Check | Subject | Verdict | Detail |",
		"|---|---|---|---|",
		...rows.map((r) => `| ${r.check} | ${cell(r.subject)} | ${r.verdict === "fail" ? "**FAIL**" : r.verdict} | ${cell(r.detail)} |`),
	].join("\n");

// ── The command line ─────────────────────────────────────────────────────────────────────────

const git = (args: string[], quiet = false): string =>
	execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", quiet ? "ignore" : "inherit"] });

const gh = (path: string): string => execFileSync("gh", ["api", path, "--jq", ".body // \"\""], { encoding: "utf8" });

const repoName = (): string => process.env.GITHUB_REPOSITORY ?? execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { encoding: "utf8" }).trim();

type Args = { command: string; flags: Map<string, string[]> };

const parseArgs = (argv: string[]): Args => {
	const [command = "", ...rest] = argv;
	const flags = new Map<string, string[]>();
	for (let i = 0; i < rest.length; i++) {
		const name = rest[i]!;
		if (!name.startsWith("--") || rest[i + 1] === undefined) usage(`bad argument ${name}`);
		flags.set(name.slice(2), [...(flags.get(name.slice(2)) ?? []), rest[++i]!]);
	}
	return { command, flags };
};

function usage(message: string): never {
	console.error(`criteria-check: ${message}\nusage: see the header of scripts/criteria-check.ts`);
	process.exit(2);
}

const one = (args: Args, name: string): string | undefined => args.flags.get(name)?.[0];
const need = (args: Args, name: string): string => one(args, name) ?? usage(`--${name} is required`);

/** The pull request's body and the issues it names, with each issue's criteria. */
const plan = (args: Args): { body: string; issues: Array<IssueCriteria & { mode: Mode }> } => {
	const issueFiles = new Map(
		(args.flags.get("issue-file") ?? []).map((spec) => {
			const [n, ...path] = spec.split("=");
			return [Number(n), path.join("=")] as const;
		}),
	);
	const pr = one(args, "pr");
	const bodyFile = one(args, "body-file");
	const repo = pr === undefined ? undefined : repoName();
	const body = bodyFile !== undefined ? readFileSync(bodyFile, "utf8") : pr !== undefined ? gh(`repos/${repo}/pulls/${pr}`) : usage("--pr or --body-file is required");
	const closes = closedIssues(body, repo);
	const criteriaFor = criteriaPrIssues(body).filter((n) => !closes.includes(n));
	const issues = [...closes.map((n) => [n, "implementation"] as const), ...criteriaFor.map((n) => [n, "criteria"] as const)].map(([n, mode]) => {
		const file = issueFiles.get(n);
		const issueBody = file !== undefined ? readFileSync(file, "utf8") : gh(`repos/${repo ?? repoName()}/issues/${n}`);
		return { ...criteriaOf(n, issueBody), mode };
	});
	return { body, issues };
};

const output = (name: string, value: string) => {
	if (process.env.GITHUB_OUTPUT !== undefined) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
};

const summary = (text: string) => {
	console.log(text);
	if (process.env.GITHUB_STEP_SUMMARY !== undefined) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
};

const describeIssue = (i: IssueCriteria & { mode: Mode }) =>
	i.kind === "none"
		? `#${i.issue}: no criteria block (${i.mode === "criteria" ? "criteria PR" : "closed"}); nothing to check`
		: i.kind === "error"
			? `#${i.issue}: the criteria block does not parse:\n${i.error}`
			: `#${i.issue}: criteria block ${i.criteria.digest}, ${i.mode === "criteria" ? "criteria PR" : "closed by this PR"}: ${i.criteria.failToPass.length} fail-to-pass, ${i.criteria.guards.length} guards, ${i.criteria.artifacts.length} artefacts`;

const runPlan = (args: Args) => {
	const { issues } = plan(args);
	if (issues.length === 0) summary("criteria-check: the pull request closes no issue and writes criteria for none; nothing to check (note)");
	for (const i of issues) summary(`criteria-check: ${describeIssue(i)}`);
	output("needed", String(issues.some((i) => i.kind === "criteria")));
	if (issues.some((i) => i.kind === "error")) process.exit(1);
};

/** Workspace packages with a vitest suite, relative to the checkout. */
const vitestPackages = (root: string): string[] =>
	["packages", "examples"].flatMap((dir) =>
		existsSync(join(root, dir))
			? readdirSync(join(root, dir))
					.map((name) => `${dir}/${name}`)
					.filter((pkg) => {
						const manifest = join(root, pkg, "package.json");
						if (!existsSync(manifest)) return false;
						const test = (JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: { test?: string } }).scripts?.test;
						return test !== undefined && /\bvitest\b/.test(test);
					})
			: [],
	);

/**
 * Packages whose suites take longest, slowest first: `results` starts them before the rest, so the longest one
 * does not begin after the others have finished. `packages/postgres` runs its files serially on one database
 * (about 5.8 min, docs/research/2026-12-16-ci-time.md §4.4).
 */
export const SLOWEST_FIRST = ["packages/postgres"];

/** The order `results` runs `packages` in: those of `SLOWEST_FIRST` in its order, then the rest as given. */
export const queueOrder = (packages: string[]): string[] => [
	...SLOWEST_FIRST.filter((pkg) => packages.includes(pkg)),
	...packages.filter((pkg) => !SLOWEST_FIRST.includes(pkg)),
];

const runResults = async (args: Args) => {
	const out = resolve(need(args, "out"));
	const root = git(["rev-parse", "--show-toplevel"]).trim();
	const tmp = mkdtempSync(join(tmpdir(), "criteria-check-"));
	const packages = vitestPackages(root);
	const tests: TestResult[] = [];
	const crashed: string[] = [];
	const queue = queueOrder(packages);
	const worker = async () => {
		for (let pkg = queue.shift(); pkg !== undefined; pkg = queue.shift()) {
			const file = join(tmp, `${pkg.replace(/\//g, "_")}.json`);
			const code = await new Promise<number | null>((done) => {
				const child = spawn("pnpm", ["exec", "vitest", "run", "--reporter=dot", "--reporter=json", `--outputFile.json=${file}`], { cwd: join(root, pkg), stdio: ["ignore", "inherit", "inherit"] });
				child.on("close", done);
			});
			if (!existsSync(file)) {
				crashed.push(pkg);
				console.error(`criteria-check: ${pkg} wrote no results (exit ${code})`);
				continue;
			}
			tests.push(...fromVitest(JSON.parse(readFileSync(file, "utf8")) as VitestJson, root));
		}
	};
	await Promise.all(Array.from({ length: Math.min(4, packages.length) }, worker));
	rmSync(tmp, { recursive: true, force: true });
	tests.sort((a, b) => a.file.localeCompare(b.file) || a.fullName.localeCompare(b.fullName));
	writeFileSync(out, `${JSON.stringify({ tests, crashed: crashed.sort() } satisfies Results)}\n`);
	console.log(`criteria-check: ${tests.length} test results of ${packages.length} packages written to ${out}`);
};

const runCheck = (args: Args) => {
	const { issues } = plan(args);
	const baseRef = need(args, "base");
	const headRef = need(args, "head");
	const mergeBase = git(["merge-base", baseRef, headRef]).trim();
	const show = (ref: string) => (path: string) => {
		try {
			return git(["show", `${ref}:${path}`], true);
		} catch {
			return undefined;
		}
	};
	const changed = git(["diff", "--name-status", "--no-renames", `${mergeBase}..${headRef}`])
		.split("\n")
		.filter((l) => l !== "")
		.map((l) => {
			const [status, path] = l.split("\t");
			return { status: status!, path: path! };
		});
	const repo: RepoView = { base: show(mergeBase), head: show(headRef), changed };
	const results = (name: string): Results => JSON.parse(readFileSync(need(args, name), "utf8")) as Results;
	let failed = false;
	if (issues.length === 0) summary("criteria-check: the pull request closes no issue and writes criteria for none; nothing to check (note)");
	for (const i of issues) {
		summary(`\n### criteria-check: ${describeIssue(i)}\n`);
		if (i.kind === "error") failed = true;
		if (i.kind !== "criteria") continue;
		const rows = decide({ mode: i.mode, criteria: i.criteria, repo, baseResults: results("base-results"), headResults: results("head-results") });
		summary(table(rows));
		if (rows.some((r) => r.verdict === "fail")) failed = true;
	}
	summary(failed ? "\ncriteria-check: FAILED" : "\ncriteria-check: passed");
	process.exit(failed ? 1 : 0);
};

const main = async () => {
	const args = parseArgs(process.argv.slice(2));
	if (args.command === "plan") runPlan(args);
	else if (args.command === "results") await runResults(args);
	else if (args.command === "check") runCheck(args);
	else usage(`unknown command ${args.command || "(none)"}`);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) await main();
