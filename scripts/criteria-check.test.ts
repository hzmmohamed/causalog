/**
 * Tests of scripts/criteria-check.ts: the YAML subset, the block's schema (the #350 block of
 * docs/factory/criteria.md among them), the PR body's keywords, the test-call scanner, the decisions on
 * fixtures, and one run of `check` in a scratch git repository.
 *
 *   node --test scripts/criteria-check.test.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
	closedIssues,
	criteriaOf,
	criteriaPrIssues,
	decide,
	findBlocks,
	findTestCalls,
	globToRegExp,
	markersIn,
	parseYaml,
	queueOrder,
	sectionOf,
	SLOWEST_FIRST,
	SYNC_PROTOCOL,
	SYNC_SPEC,
} from "./criteria-check.ts";
import type { Criteria, Mode, Results, Row, TestResult } from "./criteria-check.ts";

const root = resolve(import.meta.dirname, "..");
const script = resolve(import.meta.dirname, "criteria-check.ts");
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "criteria-check", name), "utf8");
const issueBody = (yaml: string) => `Some prose.\n\n## Completion criteria\n\n\`\`\`yaml\n${yaml}\`\`\`\n\n**Snapshot**\n`;

const parsed = (issue: number, yaml: string): Criteria => {
	const r = criteriaOf(issue, issueBody(yaml));
	assert.equal(r.kind, "criteria", r.kind === "error" ? r.error : "no block");
	return (r as { criteria: Criteria }).criteria;
};
const parseError = (issue: number, yaml: string): string => {
	const r = criteriaOf(issue, issueBody(yaml));
	assert.equal(r.kind, "error");
	return (r as { error: string }).error;
};

describe("the YAML subset", () => {
	test("mappings, sequences, items with keys, quotes, flow sequences, block scalars and comments", () => {
		const value = parseYaml(
			[
				"a: 1            # a comment",
				"b: plain text, with commas",
				"c: \"quoted: with # no comment\"",
				"d: 'it''s'",
				"e: [x, \"@scoped/pkg\", 3]",
				"f:",
				"  - one",
				"  - k: v",
				"    m: >",
				"      folded",
				"      lines",
				"",
				"      new paragraph",
				"  - n: |",
				"      kept",
				"      lines",
				"g:",
				"- same indent",
				"h: true",
				"i: ~",
				"j: []",
				"k: https://example.com/x#y",
			].join("\n"),
		);
		assert.deepEqual(value, {
			a: 1,
			b: "plain text, with commas",
			c: "quoted: with # no comment",
			d: "it's",
			e: ["x", "@scoped/pkg", 3],
			f: ["one", { k: "v", m: "folded lines\nnew paragraph\n" }, { n: "kept\nlines\n" }],
			g: ["same indent"],
			h: true,
			i: null,
			j: [],
			k: "https://example.com/x#y",
		});
	});

	test("fails on what it does not support, with the line", () => {
		for (const [source, message] of [
			["a:\n\tb: 1", /line 2: tabs may not indent/],
			["a: {b: 1}", /line 1: unsupported YAML \(\{\)/],
			["a: &anchor x", /unsupported YAML \(&\)/],
			["a: b: c", /may not contain ": "/],
			["a: 1\na: 2", /line 2: duplicate key a/],
			["a: \"open", /unterminated double-quoted/],
			["a: [x, [y]]", /nested flow sequences/],
			["a: 1\n   b: 2", /line 2: unexpected indentation/],
			["- a\nb: 1", /line 2: unexpected b: 1/],
		] as const) {
			assert.throws(() => parseYaml(source), message, source);
		}
	});
});

describe("the criteria block", () => {
	test("the #350 block of docs/factory/criteria.md is the fixture, and parses", () => {
		const doc = readFileSync(join(root, "docs", "factory", "criteria.md"), "utf8");
		const blocks = findBlocks(doc);
		assert.equal(blocks.length, 1);
		assert.equal(`${blocks[0]!.yaml}\n`, fixture("block-350.yaml"));
		const c = parsed(350, fixture("block-350.yaml"));
		assert.deepEqual(c.failToPass.map((t) => t.id), ["C1", "C2", "C3"]);
		assert.deepEqual(c.guards.map((t) => t.id), ["G1"]);
		assert.equal(c.riskFloor, "high");
		assert.deepEqual(c.artifacts.map((a) => a.kind), ["protocol_version", "file", "file", "api_report", "changeset"]);
		assert.deepEqual(c.retire.map((r) => r.file.split("/").pop()), ["SyncHandshake.test.ts", "SyncRpc.test.ts", "SyncTraffic.test.ts", "ClockAhead.test.ts"]);
		assert.match(c.failToPass[0]!.asserts, /^A device on a memory store .* depth at most 8\.$/);
		assert.match(c.digest, /^[0-9a-f]{16}$/);
	});

	test("an issue body without a block has none; only a yaml fence whose first key is criteria counts", () => {
		assert.equal(criteriaOf(1, "No block.\n\n```yaml\nother: 1\n```\n").kind, "none");
		assert.equal(criteriaOf(1, "```ts\ncriteria: 1\n```").kind, "none");
		const crlf = issueBody(fixture("block-350.yaml")).replace(/\n/g, "\r\n");
		assert.equal(criteriaOf(350, crlf).kind, "criteria");
	});

	test("two blocks are an error", () => {
		const yaml = "criteria: 1\nissue: 7\npass_to_pass: all\nscope: [a/**]\n";
		const r = criteriaOf(7, `${issueBody(yaml)}\n${issueBody(yaml)}`);
		assert.equal(r.kind, "error");
		assert.match((r as { error: string }).error, /2 criteria blocks/);
	});

	test("every problem is reported: unknown keys, the wrong issue, names, ids, retire, artefacts", () => {
		const error = parseError(
			7,
			[
				"criteria: 2",
				"issue: 8",
				"artefacts: []",
				"risk_floor: severe",
				"fail_to_pass:",
				"  - id: C1",
				"    file: src/a.test.ts",
				"    name: \"no prefix\"",
				"    asserts: x",
				"  - id: C1",
				"    file: src/a.ts",
				"    name: \"#7: b\"",
				"    asserts: x",
				"  - id: C2",
				"    file: src/b.test.ts",
				"    name: \"#7: c\"",
				"pass_to_pass: some",
				"retire:",
				"  - file: src/a.test.ts",
				"    reason: r",
				"  - file: src/a.test.ts",
				"    name: n",
				"    matching: m",
				"    reason: r",
				"artifacts:",
				"  - spec: prose",
				"  - file: x.md",
				"    matches: \"(\"",
				"scope: []",
			].join("\n") + "\n",
		);
		for (const expected of [
			/artefacts: unknown key/,
			/criteria: must be 1/,
			/issue: must be 7/,
			/risk_floor: must be low, medium or high/,
			/fail_to_pass\[0\]\.name: must start with "#7: "/,
			/fail_to_pass\[1\]\.id: duplicate id C1/,
			/fail_to_pass\[1\]\.file: must be a test file/,
			/fail_to_pass\[2\]\.asserts: missing/,
			/pass_to_pass: must be "all"/,
			/retire\[0\]: needs exactly one of name and matching/,
			/retire\[1\]: needs exactly one of name and matching/,
			/artifacts\[0\]: must start with protocol_version, changeset, api_report or file/,
			/artifacts\[1\]\.matches: not a regular expression/,
			/scope: names no path/,
		]) {
			assert.match(error, expected);
		}
	});
});

describe("the pull request's body", () => {
	test("GitHub's closing keywords, this repository only", () => {
		const body = "Closes #350. fixes: #12, Resolved #9\nsee #4; closes other/repo#5; closes hzm/causalog#6\nRefs #7";
		assert.deepEqual(closedIssues(body, "hzm/causalog"), [350, 12, 9, 6]);
		assert.deepEqual(closedIssues(body), [350, 12, 9]);
	});

	test("Criteria for #n names a criteria PR", () => {
		assert.deepEqual(criteriaPrIssues("Criteria for #350.\ncriteria  for #350 and Criteria for #12"), [350, 12]);
		assert.deepEqual(criteriaPrIssues("the criteria of #350"), []);
	});
});

describe("test calls in a source", () => {
	const src = [
		"// it.effect.fails(\"in a comment\", () => {})",
		"/** it(\"in a doc comment\", () => {}) */",
		"const s = \"it('in a string', () => {})\"",
		"it.effect.fails(\"#350: a ) in the title\", () =>",
		"\tEffect.gen(function* () {",
		"\t\tconst re = /\\)+/g",
		"\t\tconst t = `${f(\")\")} )`",
		"\t\texpect(x).toBe(\")\")",
		"\t})",
		")",
		"test.skip('single \\'quoted\\'', () => {})",
		"it(`v${version} generated`, () => {})",
		"it . effect (\"spaced\", () => {})",
		"describe(\"d\", () => { it(\"nested\", () => { expect(a / b).toBe(1) }) })",
	].join("\n");

	test("finds direct calls with literal titles, ignoring comments and strings", () => {
		const calls = findTestCalls(src);
		assert.deepEqual(
			calls.map((c) => [c.title, c.modifiers.join("."), c.line]),
			[
				["#350: a ) in the title", "effect.fails", 4],
				["single 'quoted'", "skip", 11],
				["spaced", "effect", 13],
				["nested", "", 14],
			],
		);
	});

	test("the arguments run from the opening to the matching parenthesis", () => {
		const [first] = findTestCalls(src);
		assert.ok(first!.args.startsWith("(\"#350: a ) in the title\""));
		assert.ok(first!.args.endsWith("\t})\n)"));
	});
});

test("results queues the slowest packages first", () => {
	assert.equal(SLOWEST_FIRST[0], "packages/postgres");
	const packages = ["examples/company", "packages/api", "packages/causalog", "packages/postgres", "packages/sqlite"];
	assert.deepEqual(queueOrder(packages), [
		"packages/postgres",
		"examples/company",
		"packages/api",
		"packages/causalog",
		"packages/sqlite",
	]);
	// a slow package absent from the checkout is not queued; the rest keep their order
	assert.deepEqual(queueOrder(["packages/api", "packages/sqlite"]), ["packages/api", "packages/sqlite"]);
	// the workspace's own packages: Postgres first, each package once
	const workspace = ["packages", "examples"].flatMap((dir) => readdirSync(join(root, dir)).map((name) => `${dir}/${name}`));
	const ordered = queueOrder(workspace);
	assert.equal(ordered[0], "packages/postgres");
	assert.deepEqual([...ordered].sort(), [...workspace].sort());
	// and `results` runs its queue in that order
	assert.match(readFileSync(script, "utf8"), /const queue = queueOrder\(packages\);/);
});

test("globs", () => {
	assert.ok(globToRegExp("packages/sync/**").test("packages/sync/src/a/b.ts"));
	assert.ok(globToRegExp("docs/**/x.md").test("docs/x.md"));
	assert.ok(globToRegExp("docs/**/x.md").test("docs/a/b/x.md"));
	assert.ok(!globToRegExp("api/*.md").test("api/a/b.md"));
	assert.ok(globToRegExp(".changeset/**").test(".changeset/x.md"));
	assert.ok(!globToRegExp("packages/sync/**").test("packages/synchro/a.ts"));
});

test("sections of a Markdown file", () => {
	const md = "# T\n## 4. A\nbudgets\n### 4.1 B\nmore\n## 5. C\nother";
	assert.equal(sectionOf(md, "## 4."), "## 4. A\nbudgets\n### 4.1 B\nmore");
	assert.equal(sectionOf(md, "## 9."), undefined);
});

// ── Decisions ────────────────────────────────────────────────────────────────────────────────

const FILE = "packages/x/src/test/X.test.ts";
const NAME = "#7: splits by the hub's budgets";
const GUARD = "#7: falls back to the defaults";

const block = (extra = "") =>
	parsed(
		7,
		[
			"criteria: 1",
			"issue: 7",
			"fail_to_pass:",
			"  - id: C1",
			`    file: ${FILE}`,
			`    name: "${NAME}"`,
			"    asserts: splits",
			"guards:",
			"  - id: G1",
			`    file: ${FILE}`,
			`    name: "${GUARD}"`,
			"    asserts: falls back",
			"pass_to_pass: all",
			"retire:",
			`  - file: ${FILE}`,
			"    matching: \"version [0-9]\"",
			"    reason: the window moves",
			"laws: [packages/x/src/test/Law.test.ts]",
			"checks: [test]",
			"scope: [packages/x/**]",
			extra,
		].join("\n") + "\n",
	);

const testFile = (opts: { criteria?: string; guard?: string; old?: string; body?: string } = {}) =>
	[
		"import { it } from \"@effect/vitest\"",
		`it${opts.old ?? ""}("old test", () => {})`,
		"it(\"at version 8\", () => {})",
		opts.criteria === undefined ? "" : `it.effect${opts.criteria}("${NAME}", () => Effect.gen(function* () {\n\texpect(${opts.body ?? "split(50)"}).toBe(true)\n}))`,
		opts.guard === undefined ? "" : `it.effect${opts.guard}("${GUARD}", () => Effect.sync(() => expect(fallback()).toBe(true)))`,
	].join("\n");

const results = (statuses: Record<string, string>, crashed: string[] = []): Results => ({
	tests: Object.entries(statuses).map(([title, status]): TestResult => ({ file: title === "law" ? "packages/x/src/test/Law.test.ts" : FILE, fullName: title, title, status })),
	crashed,
});

const files = (map: Record<string, string>) => (path: string) => map[path];
const law = { "packages/x/src/test/Law.test.ts": "it(\"law\", () => {})", "package.json": JSON.stringify({ scripts: { test: "x" } }) };

const run = (mode: Mode, base: Record<string, string>, head: Record<string, string>, baseResults: Results, headResults: Results, changed: string[] = [FILE], criteria = block()) =>
	decide({
		mode,
		criteria,
		repo: { base: files({ ...law, ...base }), head: files({ ...law, ...head }), changed: changed.map((path) => ({ status: base[path] === undefined ? "A" : "M", path })) },
		baseResults,
		headResults,
	});

const fails = (rows: Row[]) => rows.filter((r) => r.verdict === "fail").map((r) => `${r.check}: ${r.detail}`);
const okAll = (rows: Row[]) => assert.deepEqual(fails(rows), [], JSON.stringify(rows, null, 1));
const failsWith = (rows: Row[], pattern: RegExp) => assert.ok(fails(rows).some((f) => pattern.test(f)), `expected ${pattern} in ${JSON.stringify(fails(rows))}`);

const base0 = { [FILE]: testFile() };
const baseResults0 = results({ "old test": "passed", "at version 8": "passed", law: "passed" });
const criteriaHead = { [FILE]: testFile({ criteria: ".fails", guard: "" }) };
const criteriaResults = results({ "old test": "passed", "at version 8": "passed", [NAME]: "passed", [GUARD]: "passed", law: "passed" });

describe("a criteria PR", () => {
	test("passes when it adds the test as .fails, its body failing, and the guard passing", () => {
		const rows = run("criteria", base0, criteriaHead, baseResults0, criteriaResults);
		okAll(rows);
		assert.ok(rows.some((r) => r.check === "fail-to-pass" && r.verdict === "pass"));
		assert.ok(rows.some((r) => r.check === "guard" && r.verdict === "pass"));
	});

	test("fails when the test is not .fails, or its body passes on today's code", () => {
		failsWith(run("criteria", base0, { [FILE]: testFile({ criteria: "", guard: "" }) }, baseResults0, criteriaResults), /not marked \.fails/);
		failsWith(run("criteria", base0, criteriaHead, baseResults0, results({ "old test": "passed", "at version 8": "passed", [NAME]: "failed", [GUARD]: "passed", law: "passed" })), /its body passes on today's code/);
		failsWith(run("criteria", base0, { [FILE]: testFile({ criteria: ".skip", guard: "" }) }, baseResults0, criteriaResults), /not marked \.fails/);
	});

	test("fails when a test is missing, or the guard was added as .fails", () => {
		failsWith(run("criteria", base0, base0, baseResults0, baseResults0), /fail-to-pass: missing: the criteria PR adds it/);
		failsWith(run("criteria", base0, base0, baseResults0, baseResults0), /guard: missing at the head/);
		failsWith(run("criteria", base0, { [FILE]: testFile({ criteria: ".fails", guard: ".fails" }) }, baseResults0, criteriaResults), /\.fails at the head .*: a guard is an ordinary test/);
	});

	test("fails when it changes anything but tests, or leaves the scope", () => {
		failsWith(run("criteria", base0, criteriaHead, baseResults0, criteriaResults, [FILE, "packages/x/src/Code.ts"]), /a criteria PR changes test files only/);
		failsWith(run("criteria", base0, criteriaHead, baseResults0, criteriaResults, [FILE, "packages/y/src/test/Y.test.ts"]), /outside the block's scope/);
	});

	test("fails when a test of the base disappears; retire does not apply to a criteria PR", () => {
		const lost = results({ "old test": "passed", [NAME]: "passed", [GUARD]: "passed", law: "passed" });
		failsWith(run("criteria", base0, criteriaHead, baseResults0, lost), /pass-to-pass: disappeared/);
	});
});

const implBase = criteriaHead;
const implBaseResults = criteriaResults;
const implHead = { [FILE]: testFile({ criteria: "", guard: "" }) };
const implResults = criteriaResults;

describe("the implementation PR", () => {
	test("passes when only .fails is removed, and everything still passes", () => {
		const rows = run("implementation", implBase, implHead, implBaseResults, implResults);
		okAll(rows);
		assert.ok(rows.some((r) => r.detail === "fails on the base, passes at the head; only .fails removed"));
		assert.ok(rows.some((r) => r.check === "checks" && r.verdict === "note"));
	});

	test("fails when the test is still .fails, skipped, missing, or fails at the head", () => {
		failsWith(run("implementation", implBase, implBase, implBaseResults, implResults), /still \.fails at the head/);
		failsWith(run("implementation", implBase, { [FILE]: testFile({ criteria: ".skip", guard: "" }) }, implBaseResults, implResults), /\.skip at the head/);
		failsWith(run("implementation", implBase, { [FILE]: testFile({ guard: "" }) }, implBaseResults, implResults), /fail-to-pass: missing at the head/);
		failsWith(run("implementation", implBase, implHead, implBaseResults, results({ "old test": "passed", "at version 8": "passed", [NAME]: "failed", [GUARD]: "passed", law: "passed" })), /failed at the head/);
	});

	test("fails when the test is not on the base, or passes there", () => {
		failsWith(run("implementation", base0, implHead, baseResults0, implResults), /not on the base: the criteria tests land first/);
		failsWith(run("implementation", implHead, implHead, implResults, implResults), /passes on the base \(it is there without \.fails\), so it never was a fail-to-pass test/);
		failsWith(run("implementation", implBase, implHead, results({ "old test": "passed", "at version 8": "passed", [NAME]: "failed", [GUARD]: "passed", law: "passed" }), implResults), /its body passes on the base/);
	});

	test("fails when the criteria test's body changed, or the guard changed at all", () => {
		failsWith(run("implementation", implBase, { [FILE]: testFile({ criteria: "", guard: "", body: "split(2000)" }) }, implBaseResults, implResults), /changed beyond removing \.fails/);
		const guardEdited = { [FILE]: implHead[FILE]!.replace("fallback()", "fallback(true)") };
		failsWith(run("implementation", implBase, guardEdited, implBaseResults, implResults), /guard: the test changed/);
		// Whitespace is not a change.
		okAll(run("implementation", implBase, { [FILE]: implHead[FILE]!.replace("\texpect(", "\t\t expect(") }, implBaseResults, implResults));
	});

	test("pass-to-pass: a test that disappears, is skipped, fails or is made .fails fails it; a retired one is a note", () => {
		const without = (title: string, status?: string) => results({ ...{ "old test": "passed", "at version 8": "passed", [NAME]: "passed", [GUARD]: "passed", law: "passed" }, ...(status === undefined ? {} : { [title]: status }) });
		const gone = { ...without("x"), tests: without("x").tests.filter((t) => t.title !== "old test") };
		failsWith(run("implementation", implBase, implHead, implBaseResults, gone), /pass-to-pass: disappeared/);
		failsWith(run("implementation", implBase, implHead, implBaseResults, without("old test", "skipped")), /passes on the base, skipped at the head/);
		failsWith(run("implementation", implBase, implHead, implBaseResults, without("old test", "failed")), /passes on the base, fails at the head/);
		failsWith(run("implementation", implBase, { [FILE]: testFile({ criteria: "", guard: "", old: ".fails" }) }, implBaseResults, implResults), /made \.fails at the head/);
		const renamed = { ...implResults, tests: implResults.tests.map((t) => (t.title === "at version 8" ? { ...t, title: "at version 9", fullName: "at version 9" } : t)) };
		const rows = run("implementation", implBase, implHead, implBaseResults, renamed);
		okAll(rows);
		assert.ok(rows.some((r) => r.verdict === "note" && /retired by the block: the window moves/.test(r.detail)));
		failsWith(run("implementation", implBase, implHead, implBaseResults, { ...implResults, crashed: ["packages/x"] }), /did not report at the head/);
	});

	test("fails when a law changes, the diff leaves the scope, or a check is not a script", () => {
		failsWith(run("implementation", implBase, implHead, implBaseResults, implResults, [FILE, "packages/x/src/test/Law.test.ts"]), /laws: changed/);
		failsWith(run("implementation", implBase, implHead, implBaseResults, implResults, [FILE, "README.md"]), /scope: outside the block's scope/);
		const unknown = parsed(7, "criteria: 1\nissue: 7\npass_to_pass: all\nchecks: [tset]\nscope: [packages/x/**]\n");
		failsWith(run("implementation", base0, base0, baseResults0, baseResults0, [], unknown), /checks: not a script/);
	});

	test("artefacts: protocol version, changeset, additive API report, a new match in a section", () => {
		const extra = [
			"artifacts:",
			"  - protocol_version: 9",
			"  - changeset: [causalog, \"@causalog/sync\"]",
			"  - api_report: additive",
			"  - file: docs/spec/sync-protocol.md",
			"    section: \"## 4.\"",
			"    matches: budgets",
		].join("\n");
		const spec = (v: number, s4: string, row: string) => `## 3. Versions\n\n- The protocol version of this document is **${v}**.\n\n## 4. Handshake\n${s4}\n## 5. Next\nbudgets\n## 12. Version history\n\n| Version |\n|---|\n${row}\n`;
		const base = { ...implBase, [SYNC_PROTOCOL]: "export const PROTOCOL_VERSION = 8\nexport const MINIMUM_PROTOCOL_VERSION = 7\n", [SYNC_SPEC]: spec(8, "x", "| 8 | PR146 |"), "api/causalog.api.md": "| `A` | type |\n| `B` | const |\n" };
		const head = { ...implHead, [SYNC_PROTOCOL]: "export const PROTOCOL_VERSION = 9\nexport const MINIMUM_PROTOCOL_VERSION = 8\n", [SYNC_SPEC]: spec(9, "the budgets", "| 8 | PR146 |\n| 9 | #7 |"), "api/causalog.api.md": "| `A` | type |\n| `B` | const |\n| `C` | const |\n", ".changeset/budgets.md": "---\n\"causalog\": minor\n\"@causalog/sync\": minor\n---\n\nText.\n" };
		const changed = [FILE, SYNC_PROTOCOL, SYNC_SPEC, "api/causalog.api.md", ".changeset/budgets.md"];
		const c = parsed(7, fixtureBlock(extra));
		const rows = run("implementation", base, head, implBaseResults, implResults, changed, c);
		okAll(rows);
		assert.equal(rows.filter((r) => r.check === "artefact" && r.verdict === "pass").length, 8);

		const stale = { ...head, [SYNC_PROTOCOL]: "export const PROTOCOL_VERSION = 9\nexport const MINIMUM_PROTOCOL_VERSION = 7\n", [SYNC_SPEC]: spec(9, "x", "| 9 | PR200 |"), "api/causalog.api.md": "| `A` | type |\n" };
		const bad = run("implementation", base, stale, implBaseResults, implResults, changed.filter((p) => p !== ".changeset/budgets.md"), c);
		failsWith(bad, /MINIMUM_PROTOCOL_VERSION = 8|7: the hub answers the current and the previous version/);
		failsWith(bad, /artefact: the row does not name #7/);
		failsWith(bad, /no changeset added/);
		failsWith(bad, /removed: api\/causalog\.api\.md: B/);
		failsWith(bad, /no match at the head/);
		// A match the base already has proves nothing.
		const already = { ...base, [SYNC_SPEC]: spec(8, "budgets", "| 8 | PR146 |") };
		failsWith(run("implementation", already, head, implBaseResults, implResults, changed, c), /already matches on the base/);
	});

	test("the criteria PR's own check passes on its head as the implementation's base", () => {
		// The two PRs in sequence: what the criteria PR leaves on main is what the implementation PR is judged from.
		okAll(run("criteria", base0, criteriaHead, baseResults0, criteriaResults));
		okAll(run("implementation", criteriaHead, implHead, criteriaResults, implResults));
	});
});

/** A `// @ts-expect-error #n: not built yet` line above the criteria test's statement (or, `guard`, the guard's). */
const mark = (src: string, n = 7, where: "criteria" | "guard" | "old" = "criteria") =>
	where === "criteria"
		? src.replace("\texpect(split", `\t// @ts-expect-error #${n}: not built yet\n\texpect(split`)
		: where === "guard"
			? src.replace("() => Effect.sync(", `() =>\n\t// @ts-expect-error #${n}: not built yet\n\tEffect.sync(`)
			: src.replace("it(\"old test\", () => {})", `it("old test", () => {\n\t// @ts-expect-error #${n}: not built yet\n\tx()\n})`);

describe("not-built-yet markers", () => {
	const markedBase = { [FILE]: mark(criteriaHead[FILE]!) };

	test("markersIn reads the issue number of each marker line, and nothing else", () => {
		assert.deepEqual(markersIn("// @ts-expect-error #7: not built yet\n\t// @ts-expect-error #12: not built yet\n"), [7, 12]);
		assert.deepEqual(markersIn("// @ts-expect-error\n// @ts-expect-error #7 not built\nx() // @ts-expect-error #7: not built yet\n"), []);
	});

	test("a criteria PR may mark a statement in the issue's fail-to-pass test", () => {
		okAll(run("criteria", base0, markedBase, baseResults0, criteriaResults));
	});

	test("a criteria PR fails with a marker for another issue, in a guard, or outside the fail-to-pass tests", () => {
		failsWith(run("criteria", base0, { [FILE]: mark(criteriaHead[FILE]!, 8) }, baseResults0, criteriaResults), /fail-to-pass: a not-built-yet marker for #8: a criteria test marks only #7's missing API/);
		failsWith(run("criteria", base0, { [FILE]: mark(criteriaHead[FILE]!, 7, "guard") }, baseResults0, criteriaResults), /guard: a not-built-yet marker in a guard/);
		failsWith(run("criteria", base0, { [FILE]: mark(criteriaHead[FILE]!, 7, "old") }, baseResults0, criteriaResults), /markers: 1 not-built-yet marker\(s\) for #7 outside its fail-to-pass tests/);
	});

	test("a marker naming another issue fails anywhere in a changed test file, in either kind of PR", () => {
		failsWith(run("criteria", base0, { [FILE]: mark(criteriaHead[FILE]!, 8, "old") }, baseResults0, criteriaResults), /markers: adds not-built-yet marker\(s\) naming another issue/);
		failsWith(run("implementation", implBase, { [FILE]: mark(implHead[FILE]!, 8, "old") }, implBaseResults, implResults), /markers: adds not-built-yet marker\(s\) naming another issue/);
	});

	test("swapping another issue's marker for a third issue's, or moving it to another test, fails", () => {
		const base8 = { [FILE]: mark(implBase[FILE]!, 8, "old") };
		failsWith(run("implementation", base8, { [FILE]: mark(implHead[FILE]!, 9, "old") }, implBaseResults, implResults), /markers: adds not-built-yet marker\(s\) naming another issue \(#9 in /);
		failsWith(run("implementation", base8, { [FILE]: mark(implHead[FILE]!, 8, "guard") }, implBaseResults, implResults), /markers: adds not-built-yet marker\(s\) naming another issue \(#8 in /);
	});

	test("removing another issue's marker is allowed (the PR built that API)", () => {
		okAll(run("implementation", { [FILE]: mark(implBase[FILE]!, 8, "old") }, implHead, implBaseResults, implResults));
	});

	test("the implementation PR may remove the markers with .fails", () => {
		const rows = run("implementation", markedBase, implHead, criteriaResults, implResults);
		okAll(rows);
		assert.ok(rows.some((r) => r.detail === "fails on the base, passes at the head; only .fails and 1 not-built-yet marker(s) removed"));
		// The two PRs in sequence.
		okAll(run("criteria", base0, markedBase, baseResults0, criteriaResults));
	});

	test("the implementation PR fails when it removes a marker but keeps .fails", () => {
		failsWith(run("implementation", markedBase, implBase, criteriaResults, implResults), /its not-built-yet marker is removed but it is still \.fails at the head .*must run for real/);
	});

	test("the implementation PR fails when it adds a marker, or leaves one", () => {
		failsWith(run("implementation", implBase, { [FILE]: mark(implHead[FILE]!) }, implBaseResults, implResults), /fail-to-pass: adds a not-built-yet marker: only a criteria PR adds one/);
		failsWith(run("implementation", markedBase, { [FILE]: mark(implHead[FILE]!) }, criteriaResults, implResults), /not-built-yet marker\(s\) left at the head/);
		failsWith(run("implementation", implBase, { [FILE]: mark(implHead[FILE]!, 7, "old") }, implBaseResults, implResults), /markers: 1 not-built-yet marker\(s\) for #7 at the head/);
	});

	test("the implementation PR fails on a marker for another issue", () => {
		const other = { [FILE]: mark(criteriaHead[FILE]!, 8) };
		failsWith(run("implementation", other, { [FILE]: mark(implHead[FILE]!, 8) }, criteriaResults, implResults), /a not-built-yet marker for #8/);
		failsWith(run("implementation", other, implHead, criteriaResults, implResults), /a not-built-yet marker for #8/);
	});

	test("the implementation PR fails on a marker in a guard, and on any other change to the test", () => {
		failsWith(run("implementation", implBase, { [FILE]: mark(implHead[FILE]!, 7, "guard") }, implBaseResults, implResults), /guard: a not-built-yet marker in a guard/);
		const edited = { [FILE]: testFile({ criteria: "", guard: "", body: "split(2000)" }) };
		failsWith(run("implementation", markedBase, edited, criteriaResults, implResults), /changed beyond removing \.fails and its not-built-yet markers/);
	});
});

/** The decisions block with the scope widened to the artefacts' paths. */
const fixtureBlock = (extra: string) =>
	[
		"criteria: 1",
		"issue: 7",
		"fail_to_pass:",
		"  - id: C1",
		`    file: ${FILE}`,
		`    name: "${NAME}"`,
		"    asserts: splits",
		"guards:",
		"  - id: G1",
		`    file: ${FILE}`,
		`    name: "${GUARD}"`,
		"    asserts: falls back",
		"pass_to_pass: all",
		"scope: [packages/x/**, packages/sync/**, docs/spec/**, api/**, .changeset/**]",
		extra,
	].join("\n") + "\n";

// ── The command line, in a scratch repository ────────────────────────────────────────────────

describe("check, end to end", () => {
	const scratch = () => {
		const dir = mkdtempSync(join(tmpdir(), "criteria-check-e2e-"));
		const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
		const write = (path: string, text: string) => {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		};
		g("init", "-q", "-b", "main");
		g("config", "user.email", "test@example.com");
		g("config", "user.name", "test");
		g("config", "commit.gpgsign", "false");
		return { dir, g, write };
	};
	const cli = (dir: string, args: string[]) => {
		const r = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: join(dir, ".out"), GITHUB_STEP_SUMMARY: join(dir, ".summary") } });
		return { status: r.status, out: r.stdout + r.stderr };
	};

	test("passes the implementation PR, and fails it once the criteria test is edited", () => {
		const { dir, g, write } = scratch();
		try {
			write("package.json", JSON.stringify({ scripts: { test: "x" } }));
			write("packages/x/src/test/Law.test.ts", law["packages/x/src/test/Law.test.ts"]);
			write(FILE, implBase[FILE]!);
			g("add", ".");
			g("commit", "-q", "-m", "base");
			const base = g("rev-parse", "HEAD");
			write(FILE, implHead[FILE]!);
			g("commit", "-q", "-am", "fix");
			write("issue.md", issueBody(fixtureBlock("")));
			write("body.md", "The fix.\n\nCloses #7\n");
			write("base.json", JSON.stringify(implBaseResults));
			write("head.json", JSON.stringify(implResults));
			const args = ["check", "--body-file", "body.md", "--issue-file", "7=issue.md", "--base", base, "--head", "HEAD", "--base-results", "base.json", "--head-results", "head.json"];
			const ok = cli(dir, args);
			assert.equal(ok.status, 0, ok.out);
			assert.match(ok.out, /criteria block [0-9a-f]{16}, closed by this PR/);
			assert.match(ok.out, /\| fail-to-pass \| C1 .* \| pass \| fails on the base, passes at the head/);
			assert.match(readFileSync(join(dir, ".summary"), "utf8"), /criteria-check: passed/);

			write(FILE, testFile({ criteria: "", guard: "", body: "split(2000)" }));
			g("commit", "-q", "-am", "weaken");
			const bad = cli(dir, args);
			assert.equal(bad.status, 1, bad.out);
			assert.match(bad.out, /\*\*FAIL\*\* \| the test changed beyond removing \.fails/);

			const plan = cli(dir, ["plan", "--body-file", "body.md", "--issue-file", "7=issue.md"]);
			assert.equal(plan.status, 0, plan.out);
			assert.match(readFileSync(join(dir, ".out"), "utf8"), /needed=true/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a PR that names no issue with a block passes with a note; a malformed block fails", () => {
		const { dir, write } = scratch();
		try {
			write("none.md", "Docs only.\n");
			const none = cli(dir, ["plan", "--body-file", "none.md"]);
			assert.equal(none.status, 0, none.out);
			assert.match(none.out, /closes no issue and writes criteria for none; nothing to check \(note\)/);
			assert.match(readFileSync(join(dir, ".out"), "utf8"), /needed=false/);

			write("closes.md", "Closes #8\n");
			write("plain.md", "An issue without a block.\n");
			const noBlock = cli(dir, ["plan", "--body-file", "closes.md", "--issue-file", "8=plain.md"]);
			assert.equal(noBlock.status, 0, noBlock.out);
			assert.match(noBlock.out, /#8: no criteria block \(closed\); nothing to check/);

			write("bad.md", issueBody("criteria: 1\nissue: 8\nscope: [a/**]\n"));
			const bad = cli(dir, ["plan", "--body-file", "closes.md", "--issue-file", "8=bad.md"]);
			assert.equal(bad.status, 1, bad.out);
			assert.match(bad.out, /pass_to_pass: must be "all"/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
