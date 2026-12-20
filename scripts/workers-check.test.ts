/**
 * Tests of scripts/workers-check.ts (C15), on fixtures written to a scratch directory: a static `node:` import
 * fails, a dynamic one too, a top-level `process` read fails (unguarded, and guarded in this repository's code), an
 * entry over its gzip budget fails, provider code in an Alchemy runtime entry fails unless `__ALCHEMY_RUNTIME__`
 * drops it, an import that does not resolve fails (`pg-native` excepted in a node-compat entry), every published
 * entry must be classified, and a clean entry passes.
 *
 *   node --test scripts/workers-check.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { checkEntry, type Entry, isNodeBuiltin, readBudgets, repositoryEntries, round3 } from "./workers-check.ts";

const dir = mkdtempSync(join(tmpdir(), "causalog-workers-check-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const fixture = (path: string, text: string): string => {
	const file = join(dir, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	return file;
};

const clean = (name: string, text: string, extra: Partial<Entry> = {}): Entry => ({
	name,
	file: fixture(`${name}.js`, text),
	kind: "clean",
	...extra,
});

test("a clean entry passes, and a guarded probe by a dependency is allowed", async () => {
	fixture("node_modules/probe/package.json", JSON.stringify({ name: "probe", type: "module", main: "index.js" }));
	fixture("node_modules/probe/index.js", "export const hasHrtime = typeof globalThis.process?.hrtime === 'function'\n");
	const entry = clean("clean", "import { hasHrtime } from 'probe'\nexport const greet = (name) => `hello ${name}` + hasHrtime\n");
	const report = await checkEntry(entry, {});
	assert.deepEqual(report.failures, []);
});

test("a static node: import fails", async () => {
	const entry = clean("static-node", "import { readFileSync } from 'node:fs'\nexport const read = (p) => readFileSync(p, 'utf8')\n");
	const report = await checkEntry(entry, {});
	assert.equal(report.failures.length, 1, report.failures.join("\n"));
	assert.match(report.failures[0]!, /imports the Node built-in "node:fs" \(static import, from .*static-node\.js\)/);
});

test("a Node built-in without the node: prefix, as tsup writes it, and a dynamic import fail", async () => {
	const entry = clean("dynamic-node", "export const read = async (p) => (await import('fs/promises')).readFile(p)\n");
	const report = await checkEntry(entry, {});
	assert.equal(report.failures.length, 1, report.failures.join("\n"));
	assert.match(report.failures[0]!, /imports the Node built-in "fs\/promises" \(dynamic import/);
	assert.equal(isNodeBuiltin("node:fs"), true);
	assert.equal(isNodeBuiltin("crypto"), true);
	assert.equal(isNodeBuiltin("effect"), false);
});

test("a top-level process read fails", async () => {
	const entry = clean("process-read", "export const enabled = (process.env['GES_PG_URL'] ?? '') !== ''\n");
	const report = await checkEntry(entry, {});
	assert.ok(report.failures.some((f) => /throws at import without Node's globals/.test(f)), report.failures.join("\n"));
	assert.ok(report.failures.some((f) => /reads the Node global process \(.*process-read\.js\) at import/.test(f)), report.failures.join("\n"));
});

test("a guarded top-level process read in this repository's code fails too; one inside a function passes", async () => {
	const guarded = await checkEntry(clean("guarded-read", "export const flag = globalThis.process?.env?.FLAG\n"), {});
	assert.deepEqual(guarded.failures.map((f) => f.replace(/\(.*\)/, "()")), ["reads the Node global process () at import"]);
	const lazy = await checkEntry(clean("lazy-read", "export const flag = () => globalThis.process?.env?.FLAG\n"), {});
	assert.deepEqual(lazy.failures, []);
});

test("an entry over its gzip budget fails; under it, it passes", async () => {
	const big = Array.from({ length: 4000 }, (_, i) => `export const v${i} = ${JSON.stringify(`${i * 7919}:${(i * 104729) % 9973}`)}`).join("\n");
	const entry = clean("big", `${big}\n`, { budget: "big", dependencies: [], peers: [] });
	const over = await checkEntry(entry, { "bundle.big.gzip_kB": 1, "bundle.big.with_deps_gzip_kB": 1000 });
	assert.equal(over.failures.length, 1, over.failures.join("\n"));
	assert.match(over.failures[0]!, /bundle\.big\.gzip_kB is [\d.]+ kB gzipped, over its budget of 1 kB/);
	const under = await checkEntry(entry, { "bundle.big.gzip_kB": 1000, "bundle.big.with_deps_gzip_kB": 1000 });
	assert.deepEqual(under.failures, []);
	assert.ok(under.gzipKb! > 1);
});

test("provider code in an Alchemy runtime entry fails; behind !__ALCHEMY_RUNTIME__ it is dropped", async () => {
	fixture("node_modules/@alchemy.run/fake/package.json", JSON.stringify({ name: "@alchemy.run/fake", type: "module", sideEffects: false }));
	fixture("node_modules/@alchemy.run/fake/QueueProvider.js", "export const createQueue = (name) => fetch('https://api.example/' + name)\n");
	const node = (name: string, text: string): Entry => ({ name, file: fixture(`${name}.js`, text), kind: "node-compat", alchemyRuntime: true });
	const always = await checkEntry(
		node("runtime-with-provider", "import { createQueue } from '@alchemy.run/fake/QueueProvider.js'\nexport const layer = () => createQueue('q')\n"),
		{}
	);
	assert.equal(always.failures.length, 1, always.failures.join("\n"));
	assert.match(always.failures[0]!, /holds provider code with __ALCHEMY_RUNTIME__ defined: @alchemy\.run\/fake\/QueueProvider\.js/);
	const planOnly = await checkEntry(
		node(
			"runtime-plan-only",
			"import { createQueue } from '@alchemy.run/fake/QueueProvider.js'\nexport const layer = () => { if (!globalThis.__ALCHEMY_RUNTIME__) createQueue('q'); return 1 }\n"
		),
		{}
	);
	assert.deepEqual(planOnly.failures, []);
});

test("the budgets are PF01's budgets.json", () => {
	const budgets = readBudgets(join(import.meta.dirname, "..", "packages", "causalog", "bench", "runtime", "budgets.json"));
	assert.equal(typeof budgets["bundle.root.gzip_kB"], "number");
	assert.equal(typeof budgets["bundle.memory.with_deps_gzip_kB"], "number");
	assert.equal(Object.keys(budgets).every((m) => m.startsWith("bundle.")), true);
});

test("an import that does not resolve fails; pg-native is excepted only in a node-compat entry", async () => {
	const text = (spec: string) => `let native\ntry { native = require('${spec}') } catch {}\nexport const getNative = () => native\n`;
	const entry = (name: string, kind: Entry["kind"], spec: string): Entry => ({ name, file: fixture(`${name}.js`, text(spec)), kind });
	const missing = await checkEntry(entry("compat-missing", "node-compat", "no-such-package"), {});
	assert.equal(missing.failures.length, 1, missing.failures.join("\n"));
	assert.match(missing.failures[0]!, /imports "no-such-package", which does not resolve under the workerd conditions \(require, from .*compat-missing\.js\)/);
	const pgNative = await checkEntry(entry("compat-pg-native", "node-compat", "pg-native"), {});
	assert.deepEqual(pgNative.failures, []);
	const cleanPgNative = await checkEntry(entry("clean-pg-native", "clean", "pg-native"), {});
	assert.ok(cleanPgNative.failures.some((f) => /imports "pg-native", which does not resolve/.test(f)), cleanPgNative.failures.join("\n"));
});

test("every published entry is classified: an unclassified entry, a stale name and a package with no exports fail", () => {
	const packages = join(dir, "packages");
	const pkg = (name: string, json: Record<string, unknown>) => fixture(`packages/${name}/package.json`, JSON.stringify({ name, ...json }));
	const esm = (file: string) => ({ import: { default: file } });
	pkg("core", { exports: { ".": esm("./dist/index.js"), "./extra": esm("./dist/extra.js"), "./package.json": "./package.json" } });
	pkg("tool", { bin: { tool: "./bin.js" } });
	pkg("hidden", { private: true });
	pkg("bare", { main: "./dist/index.js" });
	const { entries, skipped, failures } = repositoryEntries(packages, {
		core: { ".": { kind: "clean" }, "./gone": { kind: "clean" } },
		tool: {},
		hidden: {},
		bare: {},
		vanished: { ".": { kind: "clean" } },
	});
	assert.deepEqual(entries.map((e) => [e.name, e.kind]), [["core", "clean"]]);
	assert.deepEqual(skipped, ["hidden (private, no exports)", "tool (a command, no exports)"]);
	assert.deepEqual(failures, [
		'core: ENTRIES names "./gone", which it does not export',
		"packages/vanished: named in ENTRIES but missing",
		"bare: published with no exports, so no entry of it is checked",
		'core/extra: a published entry with no kind in scripts/workers-check.ts (ENTRIES["core"]["./extra"])',
	]);
});

test("the repository's own entries are all classified", () => {
	assert.deepEqual(repositoryEntries().failures, []);
});

test("sizes are rounded as the bench's round3 rounds them", () => {
	assert.equal(round3(24.74), 24.7);
	assert.equal(round3(20.575), 20.6);
	assert.equal(round3(105.4), 105);
});
