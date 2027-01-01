#!/usr/bin/env node
/**
 * api-report: writes down every workspace package's public surface.
 *
 *   node scripts/api-report.ts                     write `api/<package>.api.md` (and add missing budgets)
 *   node scripts/api-report.ts --check             fail when a report is stale or a package exceeds its budget
 *   node scripts/api-report.ts --check --budget f  the same against another budget file (`api/budget.json` by default)
 *   node scripts/api-report.ts --check --root d    only the package in directory d (a fixture), against the budget
 *
 * Packages come from `pnpm-workspace.yaml` (globs of the form `dir/*` or plain directories), so a new
 * package gets a report without editing this script. For each subpath of a package's `exports`
 * (except `./package.json`), the entry's `dist/<x>.d.ts|.js` is mapped back to `src/<x>.ts`, and the
 * TypeScript compiler API lists every exported declaration reachable from it: re-exports
 * (`export *`, `export { x } from`) are followed to their declarations, type-only exports count.
 * Each declaration is listed with its kind and source file (relative to the package; `node_modules`
 * paths shortened to the package name), sorted by name. No absolute paths, no line numbers.
 *
 * The walk is `api-members.ts`'s (imported, so the report and the member list cannot disagree). Each member of a
 * namespace export is listed too, as `Sync.layerHub` right after the namespace's own row, with its kind and source,
 * and so are the core kit's members (`kit.Command.make`). A package's members are its top-level exports plus
 * those, counted over its public entries; the summary line gives that count beside the declarations'.
 *
 * The error catalogue lists every exported class whose name ends in `Error` or that extends a
 * `…TaggedError…` constructor (`Schema.TaggedError`, `Schema.TaggedErrorClass`, `Data.TaggedError`).
 *
 * Two rules hold in both modes (T43): no declaration is exported from two entry points of a package, and
 * no entry point exports a declaration from a module `UNPUBLISHED` names (DR-15: those stay in the
 * source tree, compiled and tested, but outside every published entry point).
 *
 * An internal entry (`INTERNAL` below: the core's `./internal`, the store kit of the store packages, T44a) is
 * listed like any entry but is not public API: its declarations do not count toward the budget, and it may
 * export a declaration of an `UNPUBLISHED` module as a type only (the store layers name the sync ports in their
 * types); a value from such a module is a violation there too. It may not re-export what another entry exports.
 *
 * `api/budget.json` caps each package's count of distinct exported declarations (across all its
 * entry points) under `"total"`, and its count of members under `"members"` (SY-10: a new name inside a
 * namespace is a deliberate edit too). Budgets start at today's counts; todos that remove exports lower them.
 * Write mode adds a budget (and a `members` cap) for a package that has none but never raises one: going over
 * it is a deliberate edit. A package's budget is an object with those two caps and a cap per entry subpath
 * besides (`{ "total": 156, "members": 600, ".": 40, "./store": 115 }`; AE10: the root entry holds what a
 * model author uses, so it has a budget of its own). The check fails, naming the package, when a cap is missing
 * or exceeded.
 *
 * Plain Node (>= 22.18 strips the types); uses the root `typescript` dev dependency.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

import { cmp, INTERNAL, kindOf, loadPackage, membersOf, posix, root, workspacePackages } from "./api-members.ts";

const apiDir = join(root, "api");
const check = process.argv.includes("--check");
const budgetFlag = process.argv.indexOf("--budget");
const rootFlag = process.argv.indexOf("--root");
const only = rootFlag >= 0 && process.argv[rootFlag + 1] !== undefined ? resolve(process.argv[rootFlag + 1]!) : undefined;
if (only !== undefined && !check) {
	console.error("api-report: --root is for --check only (it never writes api/)");
	process.exit(2);
}
const budgetPath = budgetFlag >= 0 && process.argv[budgetFlag + 1] !== undefined ? resolve(process.argv[budgetFlag + 1]!) : join(apiDir, "budget.json");

type Decl = { name: string; kind: string; source: string };
type ErrorDecl = { name: string; extends: string; source: string; entries: string[] };
type Report = {
	pkg: string;
	file: string;
	text: string;
	count: number;
	members: number;
	perEntry: Record<string, number>;
	violations: string[];
};

/**
 * Per package, the source modules no entry point may export from (paths relative to the package).
 * causalog: the old leases and projectors' names, and the display alias (DR-15, T43). The projector is the
 * projection packages' (T45b, DR-31); the core's store kit (`./internal`) exports the helpers they build on.
 * Sync is the package @causalog/sync (T44b); the ports the stores implement for it (`SyncPorts.ts`) are
 * the store kit's (`./internal`).
 */
const UNPUBLISHED: Record<string, RegExp> = {
	"causalog":
		/^src\/(ProjectorLease|LeaseSession|ProjectorSetup|ProjectorTrace|RelationalProjector|InMemoryProjector|DisplayAlias)\.ts$/,
};

const declSource = (pkgDir: string, file: string): string => {
	const nm = file.lastIndexOf("/node_modules/");
	if (nm >= 0) {
		const rest = file.slice(nm + "/node_modules/".length).split("/");
		return rest[0]!.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0]!;
	}
	return posix(relative(pkgDir, file));
};

const md = (s: string) => s.replace(/\|/g, "\\|");

const reportPackage = (pkgDir: string): Report | undefined => {
	const loaded = loadPackage(pkgDir);
	if (loaded === undefined) return undefined;
	const { name, entries, program, checker } = loaded;
	const found = membersOf(loaded);
	const sourcesOf = (declarations: ReadonlyArray<ts.Declaration>) =>
		[...new Set(declarations.map((d) => declSource(pkgDir, d.getSourceFile().fileName)))].sort().join(", ");

	/** Distinct declarations of the package: key → decl, plus the entries reaching it. */
	const all = new Map<string, Decl>();
	const errors = new Map<string, ErrorDecl>();
	const sections: string[] = [];
	const exportedFrom = new Map<string, string[]>();
	const violations: string[] = [];
	const unpublished = UNPUBLISHED[name];
	const internal = new Set(INTERNAL[name] ?? []);
	/** Distinct declarations reached from the internal entries only (not budgeted). */
	const internalOnly = new Map<string, Decl>();
	/** Exports per entry subpath. */
	const perEntry: Record<string, number> = {};

	for (const entry of entries) {
		const sf = program.getSourceFile(entry.source);
		const moduleSymbol = sf && checker.getSymbolAtLocation(sf);
		if (!moduleSymbol) throw new Error(`api-report: ${name}: cannot read ${entry.source}`);
		const decls: Decl[] = [];
		for (const exported of checker.getExportsOfModule(moduleSymbol)) {
			const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
			const declarations = target.declarations ?? [];
			const kinds = [...new Set(declarations.map(kindOf))].sort();
			const files = [...new Set(declarations.map((d) => declSource(pkgDir, d.getSourceFile().fileName)))].sort();
			const decl: Decl = { name: exported.name, kind: kinds.join(" + ") || "unknown", source: files.join(", ") };
			decls.push(decl);
			if (internal.has(entry.subpath)) internalOnly.set(`${decl.name}\u0000${decl.source}`, decl);
			else all.set(`${decl.name}\u0000${decl.source}`, decl);
			const where = exportedFrom.get(`${decl.name}\u0000${decl.source}`) ?? [];
			where.push(entry.subpath);
			exportedFrom.set(`${decl.name}\u0000${decl.source}`, where);
			const typeOnly =
				(exported.declarations ?? []).length > 0 &&
				(exported.declarations ?? []).every((d) => ts.isTypeOnlyImportOrExportDeclaration(d));
			if (unpublished && files.some((f) => unpublished.test(f)) && !(internal.has(entry.subpath) && typeOnly))
				violations.push(`${name}: \`${entry.subpath}\` exports ${decl.name} from ${decl.source}, which no entry point may export (DR-15)`);

			// The classes of a namespace export (`export * as SyncServer from …`, `Api`) count too, in every
			// package: a namespace is how a package publishes most of its errors (T44b).
			const members = declarations.some((d) => ts.isSourceFile(d))
				? checker.getExportsOfModule(target).flatMap((m) => {
						const t = m.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(m) : m;
						return (t.declarations ?? []).map((d) => ({ d, n: m.name }));
					})
				: [];
			for (const { d, n } of [...declarations.map((d) => ({ d, n: exported.name })), ...members]) {
				if (!ts.isClassDeclaration(d)) continue;
				const heritage = (d.heritageClauses ?? [])
					.filter((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
					.flatMap((h) => h.types.map((t) => t.expression.getText(d.getSourceFile())));
				const base = heritage[0] ?? "";
				if (!n.endsWith("Error") && !/TaggedError/.test(base)) continue;
				const source = declSource(pkgDir, d.getSourceFile().fileName);
				const key = `${n}\u0000${source}`;
				const head = /^[\w.]+/.exec(base.replace(/\s+/g, ""))?.[0] ?? "";
				const prev = errors.get(key);
				// Exported by name and inside a namespace of the same entry, it is listed once.
				if (prev) {
					if (!prev.entries.includes(entry.subpath)) prev.entries.push(entry.subpath);
				} else errors.set(key, { name: n, extends: head, source, entries: [entry.subpath] });
			}
		}
		// The members inside the namespaces (and the kit), each right after its namespace's row.
		const inner: Decl[] = found
			.filter((m) => m.entry === entry.subpath && !m.topLevel)
			.map((m) => ({ name: m.name, kind: m.kind, source: sourcesOf(m.declarations) }));
		const listed = [...decls, ...inner].sort((a, b) => cmp(a.name, b.name) || cmp(a.source, b.source));
		perEntry[entry.subpath] = decls.length;
		const rows = listed.map((d) => `| \`${md(d.name)}\` | ${d.kind} | \`${d.source}\` |`);
		sections.push(
			[
				`## \`${entry.subpath}\``,
				"",
				`Source: \`${posix(relative(pkgDir, entry.source))}\` · ${decls.length} exports, ${listed.length} members${internal.has(entry.subpath) ? " · internal (not public API, not budgeted)" : ""}`,
				"",
				"| Name | Kind | Source |",
				"|---|---|---|",
				...rows,
			].join("\n"),
		);
	}

	// A pattern subpath (`./types/*`) has no one source to list: the summary names it as internal.
	const exportsMap = (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { exports?: Record<string, unknown> }).exports;
	const patterns = Object.keys(exportsMap ?? {}).filter((s) => s.includes("*"));

	for (const [key, where] of exportedFrom)
		if (where.length > 1) {
			const [n, source] = key.split("\u0000");
			violations.push(`${name}: ${n} (${source}) is exported from ${where.length} entry points: ${where.join(", ")}`);
		}

	/** Top-level exports plus namespace (and kit) members, over the public entries: what `api-members` lists. */
	const members = found.filter((m) => !m.internal).length;

	const errorRows = [...errors.values()]
		.sort((a, b) => cmp(a.name, b.name) || cmp(a.source, b.source))
		.map((e) => `| \`${md(e.name)}\` | ${e.extends ? `\`${md(e.extends)}\`` : "—"} | \`${e.source}\` | ${e.entries.map((s) => `\`${s}\``).join(", ")} |`);

	const text = [
		`# API report: \`${name}\``,
		"",
		"<!-- Generated by `pnpm api-report` (scripts/api-report.ts). Do not edit by hand. -->",
		"",
		`${all.size} distinct exported declarations and ${members} members across ${entries.length - internal.size} entry point${entries.length - internal.size === 1 ? "" : "s"} (budget in \`api/budget.json\`)${internal.size > 0 ? `, plus ${internalOnly.size} in the internal entr${internal.size === 1 ? "y" : "ies"} ${[...internal].map((s) => `\`${s}\``).join(", ")}` : ""}.`,
		"",
		...patterns.flatMap((p) => [
			`\`${p}\` publishes each module's declarations, types only, so a user's own declarations can name them: internal (not public API, not budgeted).`,
			"",
		]),
		...sections.flatMap((s) => [s, ""]),
		"## Error catalogue",
		"",
		"Exported classes whose name ends in `Error` or that extend a `TaggedError` constructor.",
		"",
		...(errorRows.length === 0
			? ["None."]
			: ["| Name | Extends | Source | Entry points |", "|---|---|---|---|", ...errorRows]),
		"",
	].join("\n");

	const file = `${name.replace(/^@/, "").replace(/\//g, "-")}.api.md`;
	return { pkg: name, file, text, count: all.size, members, perEntry, violations };
};

const reports = (only === undefined ? workspacePackages() : [only])
	.map(reportPackage)
	.filter((r): r is Report => r !== undefined);

type Budget = number | ({ total: number; members?: number } & Record<string, number>);
const budgets: Record<string, Budget> = existsSync(budgetPath)
	? (JSON.parse(readFileSync(budgetPath, "utf8")) as Record<string, Budget>)
	: {};
const totalOf = (b: Budget | undefined): number | undefined => (typeof b === "object" ? b.total : b);
const membersCapOf = (b: Budget | undefined): number | undefined => (typeof b === "object" ? b.members : undefined);
const entryBudgetsOf = (b: Budget | undefined): Array<[string, number]> =>
	typeof b === "object" ? Object.entries(b).filter(([k]) => k !== "total" && k !== "members") : [];

const problems: string[] = [];
const rel = (f: string) => posix(relative(root, f));

const known = new Set(reports.map((r) => r.file));
const stale = existsSync(apiDir) ? readdirSync(apiDir).filter((f) => f.endsWith(".api.md") && !known.has(f)) : [];

if (check) {
	for (const r of reports) {
		const path = join(apiDir, r.file);
		const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
		if (current === undefined) problems.push(`${rel(path)} is missing`);
		else if (current !== r.text) {
			const want = new Set(r.text.split("\n"));
			const have = new Set(current.split("\n"));
			const added = r.text.split("\n").filter((l) => !have.has(l));
			const removed = current.split("\n").filter((l) => !want.has(l));
			problems.push(
				[`${rel(path)} is stale:`, ...added.map((l) => `  + ${l}`), ...removed.map((l) => `  - ${l}`)].join("\n"),
			);
		}
		if (budgets[r.pkg] === undefined) problems.push(`${rel(budgetPath)} has no budget for ${r.pkg}`);
		else if (membersCapOf(budgets[r.pkg]) === undefined) problems.push(`${rel(budgetPath)} has no members cap for ${r.pkg}`);
	}
	if (only === undefined) for (const f of stale) problems.push(`api/${f} belongs to no workspace package`);
	if (only === undefined) for (const name of Object.keys(budgets))
		if (!reports.some((r) => r.pkg === name)) problems.push(`api/budget.json names ${name}, which has no report`);
} else {
	mkdirSync(apiDir, { recursive: true });
	for (const r of reports) {
		writeFileSync(join(apiDir, r.file), r.text);
		const b = budgets[r.pkg];
		if (b === undefined) budgets[r.pkg] = { total: r.count, members: r.members };
		else if (typeof b === "number") budgets[r.pkg] = { total: b, members: r.members };
		else if (b.members === undefined) {
			const { total, ...entries } = b;
			budgets[r.pkg] = { total, members: r.members, ...entries };
		}
	}
	const sorted = Object.fromEntries(Object.entries(budgets).sort(([a], [b]) => cmp(a, b)));
	writeFileSync(budgetPath, `${JSON.stringify(sorted, null, "\t")}\n`);
	for (const f of stale) problems.push(`api/${f} belongs to no workspace package; delete it`);
	console.log(`api-report: wrote ${reports.map((r) => `api/${r.file} (${r.count})`).join(", ")}`);
}

for (const r of reports) problems.push(...r.violations);

for (const r of reports) {
	const total = totalOf(budgets[r.pkg]);
	if (total !== undefined && r.count > total)
		problems.push(
			`${r.pkg} exports ${r.count} declarations, over its budget of ${total} in ${rel(budgetPath)} (raise it only deliberately)`,
		);
	const membersCap = membersCapOf(budgets[r.pkg]);
	if (membersCap !== undefined && r.members > membersCap)
		problems.push(
			`${r.pkg} has ${r.members} members, over its members cap of ${membersCap} in ${rel(budgetPath)} (raise it only deliberately)`,
		);
	for (const [subpath, cap] of entryBudgetsOf(budgets[r.pkg])) {
		const n = r.perEntry[subpath];
		if (n === undefined) problems.push(`api/budget.json caps ${r.pkg} entry ${subpath}, which it does not have`);
		else if (n > cap)
			problems.push(
				`${r.pkg} entry ${subpath} exports ${n} declarations, over its budget of ${cap} in api/budget.json (raise it only deliberately)`,
			);
	}
}

if (problems.length > 0) {
	console.error(problems.join("\n"));
	if (check) console.error("\napi-report: run `pnpm api-report` and commit api/ (budgets are edited by hand).");
	process.exit(1);
}
if (check)
	console.log(
		`api-report: ${reports
			.map((r) => {
				const b = budgets[r.pkg];
				const entries = entryBudgetsOf(b).map(([sub, cap]) => ` ${sub} ${r.perEntry[sub]}/${cap}`);
				return `${r.pkg} ${r.count}/${totalOf(b)}, members ${r.members}/${membersCapOf(b)}${entries.length > 0 ? ` (${entries.join(",").trim()})` : ""}`;
			})
			.join(", ")}; up to date`,
	);

