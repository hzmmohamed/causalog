/**
 * Tests of scripts/factory-risk.ts: the rules file (the repository's own among them), which rule each real path
 * meets, the API report diff, a criteria block's `risk_floor`, the assessment, and runs of the command in a
 * scratch git repository (the rules come from the base, so the head cannot lower its own floor). Also the verdict
 * schema of docs/factory/review.md, against review.md's own example.
 *
 *   node --test scripts/factory-risk.test.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { apiChange, assess, classify, closedIssues, maxRisk, parseRules, riskFloorOf, RULES_PATH } from "./factory-risk.ts";
import type { Assessment, Risk } from "./factory-risk.ts";

const root = resolve(import.meta.dirname, "..");
const script = resolve(import.meta.dirname, "factory-risk.ts");
const repoRules = () => parseRules(readFileSync(join(root, RULES_PATH), "utf8"));

describe("the rules file", () => {
	test("the repository's own rules parse", () => {
		const r = repoRules();
		assert.equal(r.default, "medium");
		assert.ok(r.rules.length > 5);
		assert.ok(r.apiReports !== undefined);
		assert.ok(r.watch.some((w) => w.file === "packages/sync/src/protocol/SyncProtocol.ts"));
	});

	const minimal = { version: 1, default: "medium", rules: [{ risk: "low", paths: ["docs/**"], why: "docs" }] };
	const bad = (patch: object, message: RegExp) => assert.throws(() => parseRules(JSON.stringify({ ...minimal, ...patch })), message);

	test("an unknown key, a bad level, a missing why or a bad pattern is an error", () => {
		bad({ defualt: "low" }, /unknown key defualt/);
		bad({ default: "severe" }, /default must be/);
		bad({ version: 2 }, /version must be 1/);
		bad({ rules: [{ risk: "lowest", paths: ["a"], why: "x" }] }, /rules\[0\]: risk/);
		bad({ rules: [{ risk: "low", paths: ["a"] }] }, /why is required/);
		bad({ rules: [{ risk: "low", paths: ["a"], why: "x", unless: [] }] }, /unknown key unless/);
		bad({ watch: [{ file: "a", pattern: "(", risk: "high", why: "x" }] }, /bad pattern/);
		assert.throws(() => parseRules("{"), /not JSON/);
	});
});

describe("classify, with the repository's rules", () => {
	const cases: Array<[string, Risk, string]> = [
		[".github/factory-risk.json", "high", ".github/factory-risk.json"],
		[".github/workflows/ci.yml", "high", ".github/**"],
		["scripts/criteria-check.ts", "high", "scripts/**"],
		["scripts/factory-risk.test.ts", "high", "scripts/**"],
		["package.json", "high", "package.json"],
		["packages/sync/vitest.config.ts", "high", "**/vitest.config.*"],
		["docs/factory/review.md", "high", "docs/factory/**"],
		["AGENTS.md", "high", "AGENTS.md"],
		["CLAUDE.md", "high", "CLAUDE.md"],
		// A package's AGENTS.md is documentation the package ships, not the factory's rules.
		["packages/causalog/AGENTS.md", "medium", "packages/**"],
		["packages/create-causalog/files/CLAUDE.md", "medium", "packages/**"],
		["docs/decisions/README.md", "high", "docs/decisions/**"],
		["docs/spec/event-id.md", "high", "docs/spec/event-id.md"],
		["packages/causalog/src/EventHash.ts", "high", "packages/causalog/src/EventHash.ts"],
		["packages/causalog/src/Registry.ts", "high", "packages/causalog/src/Registry.ts"],
		["packages/causalog/src/Migrations.ts", "high", "packages/*/src/**/*Migrat*.ts"],
		["packages/postgres/src/Migrate.ts", "high", "packages/*/src/**/*Migrat*.ts"],
		["packages/postgres/src/Schema.ts", "high", "packages/postgres/src/Schema.ts"],
		// The migration rule's `except` lets a migration's test fall through to the tests rule.
		["packages/kv/src/test/KvMigration.test.ts", "low", "**/test/**"],
		["packages/sync/src/test/SyncClient.test.ts", "low", "**/test/**"],
		["packages/causalog/src/Event.test-d.ts", "low", "**/*.test-d.ts"],
		["api/causalog-sync.api.md", "low", "api/*.api.md"],
		["api/budget.json", "medium", "api/**"],
		[".changeset/hub-chain-budgets.md", "low", ".changeset/*.md"],
		["docs/spec/sync-protocol.md", "medium", "docs/spec/**"],
		["docs/research/2026-12-15-software-factory.md", "low", "docs/**"],
		["README.md", "low", "*.md"],
		["packages/sync/README.md", "low", "**/README.md"],
		["packages/sync/src/device/SyncClient.ts", "medium", "packages/**"],
		["packages/testing/src/sync/SyncLaws.ts", "medium", "packages/**"],
		["pnpm-lock.yaml", "medium", "pnpm-lock.yaml"],
		["compose.yaml", "medium", "(default)"],
	];
	for (const [path, risk, rule] of cases) {
		test(`${path} is ${risk} by ${rule}`, () => {
			const c = classify(path, repoRules());
			assert.equal(c.risk, risk);
			assert.equal(c.rule, rule);
		});
	}
});

const report = (sections: Record<string, Array<[string, string]>>) =>
	`# API report: \`x\`\n\n<!-- Generated -->\n\n` +
	Object.entries(sections)
		.map(([entry, rows]) => `## \`${entry}\`\n\nSource: \`src/index.ts\`\n\n| Name | Kind | Source |\n|---|---|---|\n${rows.map(([n, k]) => `| \`${n}\` | ${k} | \`src/${n}.ts\` |`).join("\n")}\n`)
		.join("\n");

describe("API reports", () => {
	const base = report({ ".": [["A", "namespace"], ["B", "type"]], "./store": [["C", "const"]] });

	test("only new exports is additive", () => {
		const c = apiChange("api/x.api.md", base, report({ ".": [["A", "namespace"], ["B", "type"], ["D", "const"]], "./store": [["C", "const"]] }));
		assert.equal(c.change, "additive");
		assert.deepEqual(c.added, [". D"]);
	});
	test("an export gone is a removal, even with others added", () => {
		const c = apiChange("api/x.api.md", base, report({ ".": [["A", "namespace"], ["D", "const"]], "./store": [["C", "const"]] }));
		assert.equal(c.change, "removal");
		assert.deepEqual(c.removed, [". B"]);
	});
	test("an export moved to another entry point is a removal from the first", () => {
		const c = apiChange("api/x.api.md", base, report({ ".": [["A", "namespace"], ["B", "type"]], "./other": [["C", "const"]] }));
		assert.equal(c.change, "removal");
		assert.deepEqual(c.removed, ["./store C"]);
	});
	test("a changed kind is a removal", () => {
		const c = apiChange("api/x.api.md", base, report({ ".": [["A", "namespace"], ["B", "interface"]], "./store": [["C", "const"]] }));
		assert.equal(c.change, "removal");
		assert.deepEqual(c.kindChanged, [". B"]);
	});
	test("a source column or prose change is none", () => {
		assert.equal(apiChange("api/x.api.md", base, base.replace("src/A.ts", "src/moved/A.ts").replace("Generated", "Made")).change, "none");
	});
	test("a new report is additive and a deleted one a removal", () => {
		assert.equal(apiChange("api/x.api.md", undefined, base).change, "additive");
		assert.equal(apiChange("api/x.api.md", base, undefined).change, "removal");
	});
	test("the repository's own report reads its exports", () => {
		const text = readFileSync(join(root, "api/causalog-sync.api.md"), "utf8");
		assert.equal(apiChange("api/causalog-sync.api.md", text, text).change, "none");
		assert.equal(apiChange("api/causalog-sync.api.md", text, text.replace(/^\| `SyncHub` .*\n/m, "")).change, "removal");
	});
});

describe("a criteria block's risk_floor", () => {
	const issue = (yaml: string, lang = "yaml") => `Prose.\n\n## Completion criteria\n\n\`\`\`${lang}\n${yaml}\`\`\`\n`;
	test("reads the top-level key, plain or quoted, with a comment", () => {
		assert.equal(riskFloorOf(issue("criteria: 1\nissue: 350\nrisk_floor: high   # wire change\n")), "high");
		assert.equal(riskFloorOf(issue("criteria: 1\nrisk_floor: \"medium\"\n")), "medium");
	});
	test("none when the block has no risk_floor, or there is no criteria block", () => {
		assert.equal(riskFloorOf(issue("criteria: 1\nissue: 1\n")), undefined);
		assert.equal(riskFloorOf(issue("risk_floor: high\n")), undefined);
		assert.equal(riskFloorOf(issue("criteria: 1\nrisk_floor: high\n", "json")), undefined);
		assert.equal(riskFloorOf("no block at all"), undefined);
	});
	test("a nested risk_floor is not the block's", () => {
		assert.equal(riskFloorOf(issue("criteria: 1\nnotes:\n  risk_floor: high\n")), undefined);
	});
	test("a bad level is an error", () => {
		assert.throws(() => riskFloorOf(issue("criteria: 1\nrisk_floor: severe\n")), /risk_floor must be/);
	});
	test("the #350 block of docs/factory/criteria.md is high", () => {
		assert.equal(riskFloorOf(readFileSync(join(root, "docs/factory/criteria.md"), "utf8")), "high");
	});
	test("closed issues are read with GitHub's keywords", () => {
		assert.deepEqual(closedIssues("Closes #350. Fixes: #12, see #9; other/repo#4", "me/repo"), [350, 12]);
	});
});

describe("assess", () => {
	const rules = repoRules();
	const files = (...paths: string[]) => paths.map((path) => ({ status: "M", path }));

	test("the floor is the highest file", () => {
		assert.equal(assess({ rules, rulesFrom: "t", changes: files("docs/README.md") }).floor, "low");
		assert.equal(assess({ rules, rulesFrom: "t", changes: files("docs/README.md", "packages/kv/src/Store.ts") }).floor, "medium");
		assert.equal(assess({ rules, rulesFrom: "t", changes: files("docs/README.md", ".github/workflows/ci.yml") }).floor, "high");
	});
	test("a criteria floor raises, never lowers", () => {
		assert.equal(assess({ rules, rulesFrom: "t", changes: files("docs/README.md"), criteria: [{ subject: "#1", risk: "high" }] }).floor, "high");
		assert.equal(assess({ rules, rulesFrom: "t", changes: files("scripts/x.ts"), criteria: [{ subject: "#1", risk: "low" }] }).floor, "high");
	});
	test("an additive API report is medium, a removal high, beside low files", () => {
		const base = report({ ".": [["A", "const"]] });
		const add = report({ ".": [["A", "const"], ["B", "const"]] });
		const at = (b: string, h: string) => assess({ rules, rulesFrom: "t", changes: files("api/x.api.md"), base: () => b, head: () => h });
		assert.equal(at(base, base).floor, "low");
		assert.equal(at(base, add).floor, "medium");
		assert.equal(at(add, base).floor, "high");
	});
	test("a protocol version bump is high", () => {
		const file = "packages/sync/src/protocol/SyncProtocol.ts";
		const src = (v: number) => `export const PROTOCOL_VERSION = ${v}\nexport const MINIMUM_PROTOCOL_VERSION = ${v - 1}\n`;
		const a = assess({ rules, rulesFrom: "t", changes: files(file), base: () => src(8), head: () => src(9) });
		assert.equal(a.floor, "high");
		assert.equal(a.facts.filter((f) => f.kind === "watch").length, 2);
		assert.equal(assess({ rules, rulesFrom: "t", changes: files(file), base: () => src(8), head: () => `// x\n${src(8)}` }).floor, "medium");
	});
	test("maxRisk", () => {
		assert.equal(maxRisk(), "low");
		assert.equal(maxRisk("medium", "low"), "medium");
	});
});

describe("the command", () => {
	const scratch = () => {
		const dir = mkdtempSync(join(tmpdir(), "factory-risk-"));
		const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
		const write = (path: string, text: string) => {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		};
		g("init", "-q", "-b", "main");
		return { dir, g, write };
	};
	const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: join(dir, ".out"), GITHUB_STEP_SUMMARY: "" } });

	test("the head cannot lower its own floor: the rules come from the base", () => {
		const { dir, g, write } = scratch();
		try {
			write(RULES_PATH, readFileSync(join(root, RULES_PATH), "utf8"));
			write("scripts/gate.ts", "export {}\n");
			g("add", "-A");
			g("commit", "-qm", "base");
			g("checkout", "-qb", "pr");
			const lowered = JSON.parse(readFileSync(join(root, RULES_PATH), "utf8"));
			lowered.default = "low";
			lowered.rules = [{ risk: "low", paths: ["**"], why: "everything is fine" }];
			write(RULES_PATH, JSON.stringify(lowered));
			write("scripts/gate.ts", "export const loosened = true\n");
			g("commit", "-qam", "lower the floor");
			const r = run(dir, "--base", "main", "--head", "pr", "--json");
			assert.equal(r.status, 0, r.stderr);
			const a = JSON.parse(r.stdout) as Assessment;
			assert.equal(a.floor, "high");
			assert.equal(a.files.find((f) => f.path === RULES_PATH)?.rule, ".github/factory-risk.json");
			assert.match(a.rules, /at main$/);
			assert.equal(readFileSync(join(dir, ".out"), "utf8"), "risk=high\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("--files with a criteria file, as a table; a base without rules is an error", () => {
		const { dir, g, write } = scratch();
		try {
			write("README.md", "x\n");
			g("add", "-A");
			g("commit", "-qm", "base");
			write(RULES_PATH, readFileSync(join(root, RULES_PATH), "utf8"));
			write("issue.md", "```yaml\ncriteria: 1\nrisk_floor: medium\n```\n");
			const r = run(dir, "--files", "docs/a.md", "README.md", "--criteria-file", "issue.md");
			assert.equal(r.status, 0, r.stderr);
			assert.match(r.stdout, /floor \*\*medium\*\*/);
			assert.match(r.stdout, /\| criteria \| issue\.md \| medium \|/);
			const noRules = run(dir, "--base", "main", "--head", "main");
			assert.equal(noRules.status, 1);
			assert.match(noRules.stderr, /not on main; pass --rules/);
			assert.equal(run(dir, "--files", "a", "--base", "main").status, 2);
			assert.equal(run(dir, "--risk-floor", "high").status, 2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ── The verdict schema (docs/factory/verdict.schema.json) ────────────────────────────────────
//
// No dependencies, so a small checker of the JSON Schema keywords the verdict schema uses: type, enum, const,
// required, properties, additionalProperties, items, contains, minItems, uniqueItems, minimum, maximum,
// minLength, pattern, $ref to #/$defs, allOf and if/then. A keyword it does not know fails the test, so the
// schema cannot grow past what is checked here.

type Schema = { [k: string]: unknown };
const KNOWN_KEYWORDS = new Set([
	"$schema", "$id", "title", "description", "type", "enum", "const", "required", "properties", "additionalProperties",
	"items", "contains", "minItems", "uniqueItems", "minimum", "maximum", "minLength", "pattern", "$ref", "allOf", "if",
	"then", "$defs",
]);

const schemaErrors = (root: Schema, value: unknown, schema: Schema = root, at = "$"): string[] => {
	for (const k of Object.keys(schema)) if (!KNOWN_KEYWORDS.has(k)) throw new Error(`unchecked keyword ${k} at ${at}`);
	const errors: string[] = [];
	const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
	if (typeof schema.$ref === "string") errors.push(...schemaErrors(root, value, (root.$defs as Record<string, Schema>)[schema.$ref.replace("#/$defs/", "")]!, at));
	if (schema.type !== undefined) {
		const types = Array.isArray(schema.type) ? schema.type : [schema.type];
		const t = typeOf(value);
		if (!types.includes(t) && !(t === "integer" && types.includes("number"))) errors.push(`${at}: type ${t}, not ${types.join("|")}`);
	}
	if (schema.enum !== undefined && !(schema.enum as unknown[]).some((e) => JSON.stringify(e) === JSON.stringify(value))) errors.push(`${at}: not in enum`);
	if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(`${at}: not ${JSON.stringify(schema.const)}`);
	if (typeof value === "string") {
		if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${at}: too short`);
		if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${at}: below ${schema.minimum}`);
		if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${at}: above ${schema.maximum}`);
	}
	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${at}: fewer than ${schema.minItems} items`);
		if (schema.uniqueItems === true && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) errors.push(`${at}: items not unique`);
		if (schema.items !== undefined) value.forEach((v, i) => errors.push(...schemaErrors(root, v, schema.items as Schema, `${at}[${i}]`)));
		if (schema.contains !== undefined && !value.some((v) => schemaErrors(root, v, schema.contains as Schema).length === 0)) errors.push(`${at}: contains nothing matching`);
	}
	if (typeOf(value) === "object") {
		const o = value as Record<string, unknown>;
		for (const r of (schema.required as string[] | undefined) ?? []) if (!(r in o)) errors.push(`${at}: ${r} is required`);
		const props = (schema.properties as Record<string, Schema> | undefined) ?? {};
		for (const [k, v] of Object.entries(o)) {
			if (k in props) errors.push(...schemaErrors(root, v, props[k]!, `${at}.${k}`));
			else if (schema.additionalProperties === false) errors.push(`${at}: unknown ${k}`);
			else if (typeof schema.additionalProperties === "object") errors.push(...schemaErrors(root, v, schema.additionalProperties as Schema, `${at}.${k}`));
		}
	}
	for (const s of (schema.allOf as Schema[] | undefined) ?? []) errors.push(...schemaErrors(root, value, s, at));
	if (schema.if !== undefined && schemaErrors(root, value, schema.if as Schema).length === 0 && schema.then !== undefined) {
		errors.push(...schemaErrors(root, value, schema.then as Schema, at));
	}
	return errors;
};

describe("the verdict schema", () => {
	const schema = JSON.parse(readFileSync(join(root, "docs/factory/verdict.schema.json"), "utf8")) as Schema;
	const review = readFileSync(join(root, "docs/factory/review.md"), "utf8");
	const marker = "<!-- causalog-factory-verdict v1 -->";
	/** As a merge script would: the first ```json fence after the marker. */
	const verdictOf = (comment: string) => {
		const at = comment.indexOf(marker);
		assert.notEqual(at, -1, "no marker");
		const m = /```json\n([\s\S]*?)\n```/.exec(comment.slice(at));
		assert.ok(m !== null, "no json block after the marker");
		return JSON.parse(m[1]!) as Record<string, unknown>;
	};
	const example = () => structuredClone(verdictOf(review));
	const valid = (v: unknown) => assert.deepEqual(schemaErrors(schema, v), []);
	const invalid = (v: unknown, why: RegExp) => assert.match(schemaErrors(schema, v).join("\n"), why);
	type Finding = { severity: string; blocking: boolean };

	test("review.md's example is a valid verdict", () => valid(example()));
	test("review.md's CHANGES finding is a valid finding", () => {
		const finding = /A round-1 `CHANGES`[\s\S]*?```json\n([\s\S]*?)\n```/.exec(review)![1]!;
		assert.deepEqual(schemaErrors(schema, JSON.parse(finding), (schema.$defs as Record<string, Schema>).finding), []);
	});
	test("a GO has no blocking finding and no failed item", () => {
		const v = example();
		(v.findings as Finding[])[0]!.blocking = true;
		invalid(v, /blocking: not false/);
		const w = example();
		(w.checklist as Record<string, unknown>).scope = { result: "fail", note: "x" };
		invalid(w, /checklist\.scope\.result: not in enum/);
	});
	test("a CHANGES needs a blocking finding, and a nit cannot be it", () => {
		const v = example();
		v.verdict = "CHANGES";
		invalid(v, /contains nothing matching/);
		v.round = 1;
		(v.findings as Finding[])[0]!.blocking = true;
		invalid(v, /blocking: not false/);
		(v.findings as Finding[])[0]!.severity = "minor";
		valid(v);
	});
	test("a nit never blocks, in either round; anything above a nit always does", () => {
		const v = example();
		v.verdict = "CHANGES";
		(v.findings as Finding[])[0]!.blocking = true;
		invalid(v, /blocking: not false/);
		const w = example();
		(w.findings as Finding[])[0]!.severity = "minor";
		invalid(w, /blocking: not true/);
	});
	test("there is no round 3, the head is a full SHA, and an unknown field is refused", () => {
		invalid({ ...example(), round: 3 }, /above 2/);
		invalid({ ...example(), head_sha: "709904d" }, /does not match/);
		invalid({ ...example(), confidence: 0.9 }, /unknown confidence/);
		const v = example();
		delete (v.reviewer as Record<string, unknown>).harness;
		invalid(v, /harness is required/);
	});
});
