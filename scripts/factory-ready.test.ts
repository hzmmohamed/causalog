/**
 * Tests of scripts/factory-ready.ts: the selection over fetched data (no network), the path overlap, the PR
 * budget, the order, the output.
 *
 *   node --test scripts/factory-ready.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { budgetOf, criteriaPaths, matcher, overlapping, render, selectReady, toJson } from "./factory-ready.ts";
import type { Blocker, Issue, PullRequest } from "./factory-ready.ts";
import { criteriaOf } from "./criteria-check.ts";

const block = (issue: number, scope: string[] = ["packages/sync/**"], extra = "") =>
	`criteria: 1\nissue: ${issue}\npass_to_pass: all\n${extra}scope:\n${scope.map((s) => `  - "${s}"\n`).join("")}`;
const body = (issue: number, scope?: string[], extra?: string) =>
	`Prose.\n\n## Completion criteria\n\n\`\`\`yaml\n${block(issue, scope, extra)}\`\`\`\n`;

const issue = (number: number, over: Partial<Issue> = {}): Issue => ({
	number,
	title: `issue ${number}`,
	state: "open",
	labels: ["todo", "size: M", "criteria: approved"],
	milestone: { number: 1, title: "0.3" },
	body: body(number),
	blockedBy: [],
	...over,
});
const blocker = (number: number, state: "open" | "closed" = "open", labels: string[] = []): Blocker => ({ number, state, labels });
const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest => ({
	number,
	branch: `feat/x${number}`,
	draft: false,
	body: "",
	files: [],
	...over,
});

const readyNumbers = (issues: Issue[], prs: PullRequest[] = [], includeUnapproved = false) =>
	selectReady(issues, prs, { includeUnapproved }).ready.map((r) => r.number);
const reasonsOf = (issues: Issue[], number: number, prs: PullRequest[] = [], includeUnapproved = false) =>
	selectReady(issues, prs, { includeUnapproved }).notReady.find((r) => r.number === number)?.reasons;

describe("the conditions", () => {
	test("an approved todo issue with nothing in its way is ready", () => {
		assert.deepEqual(readyNumbers([issue(1)]), [1]);
	});

	test("an issue without the label todo, or closed, is not considered at all", () => {
		const s = selectReady([issue(1, { labels: ["criteria: approved"] }), issue(2, { state: "closed" })], []);
		assert.deepEqual([s.ready, s.notReady], [[], []]);
	});

	test("an open blocker keeps the issue out and is named; closed blockers do not", () => {
		const issues = [issue(1, { blockedBy: [blocker(9, "closed"), blocker(7), blocker(5)] }), issue(2, { blockedBy: [blocker(9, "closed")] })];
		assert.deepEqual(readyNumbers(issues), [2]);
		assert.deepEqual(reasonsOf(issues, 1), ["blocked by open #5, #7"]);
	});

	test("an open decision, owner-action or on-evidence blocker is named by its label", () => {
		const issues = [
			issue(1, { blockedBy: [blocker(3, "open", ["decision"]), blocker(4, "open", ["owner-action", "size: S"]), blocker(5, "open", ["on-evidence"])] }),
		];
		assert.deepEqual(reasonsOf(issues, 1), ["blocked by open #3 (decision), #4 (owner-action), #5 (on-evidence)"]);
	});

	test("a decision, owner-action, on-evidence, routelab or tracking issue is no thread's work", () => {
		for (const label of ["decision", "owner-action", "on-evidence", "routelab", "tracking"]) {
			const issues = [issue(1, { labels: ["todo", "criteria: approved", label] })];
			assert.deepEqual(readyNumbers(issues), [], label);
			assert.match(reasonsOf(issues, 1)![0]!, new RegExp(`not a thread's work \\(${label}\\)`));
		}
	});

	test("without the approval label the issue is not ready, with or without a block", () => {
		const issues = [issue(1, { labels: ["todo"] }), issue(2, { labels: ["todo"], body: "no block" })];
		assert.deepEqual(readyNumbers(issues), []);
		assert.deepEqual(reasonsOf(issues, 1), ["criteria not approved"]);
		assert.deepEqual(reasonsOf(issues, 2), ["criteria not approved (no block yet)"]);
	});

	test("--include-unapproved lists them, marked, and still applies every other condition", () => {
		const issues = [
			issue(1, { labels: ["todo"] }),
			issue(2, { labels: ["todo"], body: "no block" }),
			issue(3, { labels: ["todo"], blockedBy: [blocker(9)] }),
		];
		const s = selectReady(issues, [], { includeUnapproved: true });
		assert.deepEqual(s.ready.map((r) => [r.number, r.approved, r.notes]), [
			[1, false, ["unapproved"]],
			[2, false, ["unapproved, no criteria block", "paths unknown"]],
		]);
		assert.deepEqual(s.notReady.map((r) => r.number), [3]);
	});

	test("an approved issue whose block is missing or malformed is never ready, flag or not", () => {
		const issues = [issue(1, { body: "nothing" }), issue(2, { body: body(2).replace("pass_to_pass: all\n", "") })];
		for (const flag of [false, true]) {
			assert.deepEqual(readyNumbers(issues, [], flag), []);
			assert.match(reasonsOf(issues, 1, [], flag)![0]!, /approved, but the body has no criteria block/);
			assert.match(reasonsOf(issues, 2, [], flag)![0]!, /approved, but the criteria block does not parse/);
		}
	});

	test("a block on another issue's number does not parse", () => {
		assert.equal(criteriaOf(1, body(2)).kind, "error");
		assert.match(reasonsOf([issue(1, { body: body(2) })], 1)![0]!, /does not parse/);
	});

	test("every failing condition is listed", () => {
		const issues = [issue(1, { labels: ["todo"], blockedBy: [blocker(2)] })];
		assert.deepEqual(reasonsOf(issues, 1), ["blocked by open #2", "criteria not approved"]);
	});
});

describe("paths and pull requests in flight", () => {
	test("a changed file under the scope's directory glob overlaps; the pull request is named", () => {
		const prs = [pr(10, { files: ["packages/sync/src/SyncClient.ts", "README.md"] })];
		const s = selectReady([issue(1)], prs);
		assert.deepEqual(s.ready, []);
		assert.deepEqual(s.notReady[0]!.overlaps, [{ pr: 10, files: ["packages/sync/src/SyncClient.ts"] }]);
		assert.deepEqual(s.notReady[0]!.reasons, ["paths overlap open PR #10 (packages/sync/src/SyncClient.ts)"]);
	});

	test("a pull request elsewhere does not overlap, and neither does a sibling directory", () => {
		const prs = [pr(10, { files: ["packages/sync-extra/a.ts", "packages/causalog/src/Query.ts"] })];
		assert.deepEqual(readyNumbers([issue(1)], prs), [1]);
	});

	test("a draft pull request counts the same", () => {
		assert.deepEqual(readyNumbers([issue(1)], [pr(10, { draft: true, files: ["packages/sync/a.ts"] })]), []);
	});

	test("the fail_to_pass and guards files count as the issue's paths", () => {
		const extra = `fail_to_pass:\n  - id: C1\n    file: packages/other/src/test/A.test.ts\n    name: "#1: a"\n    asserts: x\nguards:\n  - id: G1\n    file: packages/third/src/test/B.test.ts\n    name: "#1: b"\n    asserts: y\n`;
		const issues = [issue(1, { body: body(1, ["packages/sync/**"], extra) })];
		assert.deepEqual(readyNumbers(issues, [pr(10, { files: ["packages/other/src/test/A.test.ts"] })]), []);
		assert.deepEqual(readyNumbers(issues, [pr(10, { files: ["packages/third/src/test/B.test.ts"] })]), []);
		assert.deepEqual(readyNumbers(issues, [pr(10, { files: ["packages/other/src/test/Z.test.ts"] })]), [1]);
	});

	test("each overlapping pull request is reported", () => {
		const prs = [pr(10, { files: ["packages/sync/a.ts"] }), pr(11, { files: ["packages/sync/b.ts", "packages/sync/c.ts", "packages/sync/d.ts"] })];
		assert.deepEqual(reasonsOf([issue(1)], 1, prs), [
			"paths overlap open PR #10 (packages/sync/a.ts)",
			"paths overlap open PR #11 (packages/sync/b.ts, packages/sync/c.ts and 1 more)",
		]);
	});

	test("changesets never overlap: each pull request adds its own", () => {
		const issues = [issue(1, { body: body(1, ["packages/sync/**", ".changeset/**"]) })];
		assert.deepEqual(readyNumbers(issues, [pr(10, { files: [".changeset/some-name.md"] })]), [1]);
	});

	test("a brief is not a progress table: it still overlaps", () => {
		const issues = [issue(1, { body: body(1, ["docs/plans/threads/0.3/**"]) })];
		assert.deepEqual(readyNumbers(issues, [pr(10, { files: ["docs/plans/threads/0.3/PR168-x.md"] })]), []);
	});

	test("the plan and the backlog never overlap: each pull request adds its own line", () => {
		const issues = [issue(1, { body: body(1, ["packages/sync/**", "docs/plans/2026-12-11-rebuild-plan.md", "docs/plans/threads/0.3/**"]) })];
		const prs = [pr(10, { files: ["docs/plans/2026-12-11-rebuild-plan.md", "docs/plans/BACKLOG.md", "docs/plans/threads/0.3/README.md"] })];
		assert.deepEqual(readyNumbers(issues, prs), [1]);
	});

	test("a renamed file counts under its old path too (the fetch lists both)", () => {
		assert.deepEqual(overlapping(["a/**"], ["b/new.ts", "a/old.ts"]), ["a/old.ts"]);
	});

	test("a pull request that closes the issue, or writes its criteria, is named", () => {
		const issues = [issue(1), issue(2)];
		const prs = [pr(10, { body: "Closes #1" }), pr(11, { body: "Criteria for #2" })];
		assert.deepEqual(reasonsOf(issues, 1, prs), ["PR #10 closes it"]);
		assert.deepEqual(reasonsOf(issues, 2, prs), ["PR #11 writes the criteria of it"]);
	});

	test("an unapproved issue with no block has no paths, so no overlap is found", () => {
		const issues = [issue(1, { labels: ["todo"], body: "" })];
		assert.deepEqual(readyNumbers(issues, [pr(10, { files: ["packages/sync/a.ts"] })], true), [1]);
	});

	test("the matcher: directory globs are prefixes, other globs are criteria-check's", () => {
		assert.equal(matcher("packages/sync/**")("packages/sync/src/a/b.ts"), true);
		assert.equal(matcher("packages/sync/*")("packages/sync/src/a.ts"), true);
		assert.equal(matcher("packages/sync/**")("packages/syncx/a.ts"), false);
		assert.equal(matcher("docs/spec/sync-protocol.md")("docs/spec/sync-protocol.md"), true);
		assert.equal(matcher("docs/architecture")("docs/architecture/x.md"), true);
		assert.equal(matcher("packages/*/src/Query.ts")("packages/causalog/src/Query.ts"), true);
		assert.equal(matcher("packages/*/src/Query.ts")("packages/causalog/src/other/Query.ts"), false);
		assert.equal(matcher("**/*.test.ts")("a/b/c.test.ts"), true);
	});

	test("criteriaPaths keeps scope first and drops duplicates", () => {
		const r = criteriaOf(350, body(350, ["a/**", "b/c.test.ts"], `guards:\n  - id: G1\n    file: b/c.test.ts\n    name: "#350: g"\n    asserts: g\n`));
		assert.equal(r.kind, "criteria");
		assert.deepEqual(criteriaPaths((r as { criteria: Parameters<typeof criteriaPaths>[0] }).criteria), ["a/**", "b/c.test.ts"]);
	});
});

describe("the order", () => {
	test("milestone, then size, then number; no milestone and no size sort last", () => {
		const m = (n: number) => ({ number: n, title: `m${n}` });
		const issues = [
			issue(10, { milestone: m(2), labels: ["todo", "size: S", "criteria: approved"] }),
			issue(11, { milestone: m(1), labels: ["todo", "size: L", "criteria: approved"] }),
			issue(12, { milestone: m(1), labels: ["todo", "size: S", "criteria: approved"] }),
			issue(13, { milestone: m(1), labels: ["todo", "size: S", "criteria: approved"] }),
			issue(14, { milestone: null, labels: ["todo", "size: S", "criteria: approved"] }),
			issue(15, { milestone: m(1), labels: ["todo", "criteria: approved"] }),
			issue(9, { milestone: m(1), labels: ["todo", "size: M", "criteria: approved"] }),
		];
		assert.deepEqual(readyNumbers(issues), [12, 13, 9, 11, 15, 10, 14]);
	});

	test("milestones sort in the backlog's order, by title, whatever their numbers", () => {
		const m = (number: number, title: string) => ({ number, title });
		const issues = [
			issue(1, { milestone: m(1, "0.3 materialisation and serverless") }),
			issue(2, { milestone: m(2, "0.4 identity, access and personal data") }),
			issue(3, { milestone: m(3, "Later, on evidence") }),
			issue(4, { milestone: m(4, "RouteLab migration") }),
			issue(5, { milestone: m(5, "First publish") }),
			issue(6, { milestone: m(6, "API clean-up") }),
			issue(7, { milestone: m(7, "Something new") }),
		];
		assert.deepEqual(readyNumbers(issues), [5, 6, 1, 2, 3, 4, 7]);
	});

	test("the input order does not matter", () => {
		const issues = [issue(3), issue(1), issue(2)];
		assert.deepEqual(readyNumbers(issues), readyNumbers([...issues].reverse()));
		assert.deepEqual(readyNumbers(issues), [1, 2, 3]);
	});
});

describe("the PR budget", () => {
	const factory = (n: number, body = "Closes #1") => pr(n, { branch: `factory/t${n}`, body });

	test("no pull requests: 0 of 6 open, 3 slots", () => {
		assert.deepEqual(budgetOf([]), { open: 0, limit: 6, criteria: 0, slots: 3, threads: 3 });
	});

	test("only factory/* branches count; criteria pull requests count against the budget, not the slots", () => {
		const prs = [factory(1), factory(2, "Criteria for #5"), factory(3, "Criteria for #6"), pr(4, { body: "Closes #7" })];
		assert.deepEqual(budgetOf(prs), { open: 3, limit: 6, criteria: 2, slots: 2, threads: 3 });
	});

	test("a pull request that has both keywords is an implementation pull request", () => {
		assert.equal(budgetOf([factory(1, "Criteria for #5\n\nCloses #5")]).criteria, 0);
	});

	test("slots never go below zero", () => {
		const prs = [1, 2, 3, 4, 5].map((n) => factory(n));
		assert.deepEqual(budgetOf(prs), { open: 5, limit: 6, criteria: 0, slots: 0, threads: 3 });
	});
});

describe("the output", () => {
	const issues = [issue(1, { title: "the first" }), issue(2, { blockedBy: [blocker(1)] })];
	const prs = [pr(10, { branch: "factory/a", body: "Closes #3", files: ["x"] })];

	test("the table lists the ready issues and the budget; --why adds the reasons", () => {
		const s = selectReady(issues, prs);
		const plain = render(s);
		assert.match(plain, /factory PRs open: 1\/6 \(0 criteria\)/);
		assert.match(plain, /ready slots: 2 of 3 implementation threads \(start at most 2\)/);
		assert.match(plain, /#1 +m1 +M +the first/);
		assert.doesNotMatch(plain, /not ready/);
		assert.match(render(s, { why: true }), /not ready \(1\):\n {2}#2 +m1 +M +blocked by open #1/);
	});

	test("a full budget says so and starts nothing", () => {
		const full = [1, 2, 3, 4, 5, 6].map((n) => pr(n, { branch: `factory/${n}`, body: n <= 3 ? "Closes #99" : "Criteria for #98" }));
		assert.match(render(selectReady(issues, full)), /the budget is full[^\n]*\nready slots: 0 of 3 .*\(start at most 0\)/);
	});

	test("--json has the budget and the ready rows; notReady only with --why", () => {
		const s = selectReady(issues, prs);
		assert.deepEqual(Object.keys(toJson(s)), ["budget", "ready"]);
		assert.deepEqual(Object.keys(toJson(s, { why: true })), ["budget", "ready", "notReady"]);
		const row = toJson(s).ready[0]!;
		assert.equal(row.number, 1);
		assert.equal(row.size, "M");
		assert.equal(row.milestone, 1);
		assert.deepEqual(row.paths, ["packages/sync/**"]);
		assert.doesNotThrow(() => JSON.parse(JSON.stringify(toJson(s, { why: true }))));
	});
});
