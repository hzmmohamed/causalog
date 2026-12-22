#!/usr/bin/env node
/**
 * import-cycles: the import graph of each workspace package's `src/` (tests excluded).
 *
 *   node scripts/import-cycles.ts            print every cycle (strongly connected component) and check the rules
 *
 * Edges are relative imports and re-exports (`import`, `export … from`, `import()`), each marked as a value
 * or a type-only edge (`import type`, `export type`, or named bindings that are all `type`). Cycles are
 * reported counting both kinds; value-only cycles are listed separately.
 *
 * Fails (exit 1) when, in `packages/causalog/src`:
 *   - a module imports `@causalog/sync` by value (T16, T44b: sync is its own package and depends on the core, never
 *     the reverse; the core keeps only the ports the stores implement, `SyncPorts.ts`);
 *   - `index.ts` (the root entry) reaches, through value imports, a module that imports `@effect/sql-pg`,
 *     `pg`, `pgsql-parser`, `effect-wide-event`, `effect/rpc` or `effect-qb` (T43: `import "causalog"`
 *     loads no SQL driver, parser, RPC or wide-event logging; QL06: nor the optional effect-qb). One edge is
 *     exempt, by name (`ROOT_LAZY_EDGES`): `Materialize.layer`'s `import("./projector/Warm.js")`, which loads
 *     the projector runtime when the layer is built (#202, Q07-3). It is exempt only while it is a dynamic
 *     `import()`, and the check fails if the edge is gone, so the exemption cannot outlive it;
 *   - the built root entry (`packages/causalog/dist`, so run after `pnpm build`), imported in a fresh Node
 *     process, loads `pgsql-parser`, `effect-qb` or `effect-wide-event` (#202: what the lazy edge defers is
 *     really deferred);
 *   - any published entry of the package (its `package.json` `exports`: `memory.ts`, the store kit
 *     `internal/index.ts`) reaches, through value imports, a SQL driver (`@effect/sql-pg`, `pg`,
 *     `@effect/sql-sqlite-node`): the drivers belong to @causalog/postgres and @causalog/sqlite (T44a); or
 *     `effect-qb`, an optional peer only the internal projector modules import (QL06, DR-15).
 *
 * Plain Node (>= 22.18 strips the types); uses the root `typescript` dev dependency to parse.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const posix = (p: string) => p.split(sep).join("/");

/** `lazy`: only through a dynamic `import()`. */
type Edge = { to: string; value: boolean; lazy: boolean };
type Graph = Map<string, Edge[]>;
/** Per module, the packages it imports by value (bare specifiers, subpaths kept). */
const externals = new Map<string, Set<string>>();

const listSources = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return name === "test" || name === "node_modules" ? [] : listSources(path);
		return /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
	});

const resolveImport = (from: string, spec: string): string | undefined => {
	if (!spec.startsWith(".")) return undefined;
	const base = resolve(dirname(from), spec);
	const stem = base.replace(/\.(js|ts|mjs|mts)$/, "");
	for (const candidate of [`${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), join(stem, "index.ts")]) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
};

const importsOf = (file: string): { spec: string; value: boolean; lazy?: boolean }[] => {
	const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false);
	const out: { spec: string; value: boolean; lazy?: boolean }[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const clause = node.importClause;
			let value = true;
			if (clause) {
				if (clause.isTypeOnly) value = false;
				else if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
					const els = clause.namedBindings.elements;
					value = els.length === 0 || els.some((e) => !e.isTypeOnly);
				}
			}
			out.push({ spec: node.moduleSpecifier.text, value });
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			let value = !node.isTypeOnly;
			if (value && node.exportClause && ts.isNamedExports(node.exportClause)) {
				const els = node.exportClause.elements;
				value = els.length === 0 || els.some((e) => !e.isTypeOnly);
			}
			out.push({ spec: node.moduleSpecifier.text, value });
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		) {
			out.push({ spec: node.arguments[0].text, value: true, lazy: true });
		} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
			out.push({ spec: node.argument.literal.text, value: false });
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
};

const buildGraph = (srcDir: string): Graph => {
	const graph: Graph = new Map();
	for (const file of listSources(srcDir)) {
		// Per target: whether any import of it is a value, and whether one is a static value import.
		const edges = new Map<string, { value: boolean; staticValue: boolean }>();
		const outside = new Set<string>();
		for (const { spec, value, lazy = false } of importsOf(file)) {
			const to = resolveImport(file, spec);
			if (to && to !== file) {
				const was = edges.get(to) ?? { value: false, staticValue: false };
				edges.set(to, { value: was.value || value, staticValue: was.staticValue || (value && !lazy) });
			} else if (!to && value && !spec.startsWith(".")) outside.add(spec);
		}
		externals.set(file, outside);
		// Lazy: every value import of the target here is a dynamic `import()`.
		graph.set(file, [...edges].map(([to, { value, staticValue }]) => ({ to, value, lazy: value && !staticValue })));
	}
	return graph;
};

/** Tarjan's strongly connected components; returns only the components with a cycle. */
const cycles = (graph: Graph, valueOnly: boolean): string[][] => {
	let index = 0;
	const idx = new Map<string, number>();
	const low = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const out: string[][] = [];
	const strong = (v: string): void => {
		idx.set(v, index);
		low.set(v, index);
		index++;
		stack.push(v);
		onStack.add(v);
		for (const { to, value } of graph.get(v) ?? []) {
			if (valueOnly && !value) continue;
			if (!graph.has(to)) continue;
			if (!idx.has(to)) {
				strong(to);
				low.set(v, Math.min(low.get(v)!, low.get(to)!));
			} else if (onStack.has(to)) low.set(v, Math.min(low.get(v)!, idx.get(to)!));
		}
		if (low.get(v) === idx.get(v)) {
			const component: string[] = [];
			let w: string;
			do {
				w = stack.pop()!;
				onStack.delete(w);
				component.push(w);
			} while (w !== v);
			if (component.length > 1) out.push(component);
		}
	};
	for (const v of [...graph.keys()].sort()) if (!idx.has(v)) strong(v);
	return out;
};

/**
 * Value-import path from `from` to the first module `to` accepts, if any (breadth-first, so the shortest), not
 * following an edge `skip` names.
 */
const valuePath = (
	graph: Graph,
	from: string,
	to: string | ((v: string) => boolean),
	skip: (from: string, edge: Edge) => boolean = () => false
): string[] | undefined => {
	const prev = new Map<string, string>([[from, from]]);
	const queue = [from];
	const found = typeof to === "string" ? (v: string) => v === to : to;
	while (queue.length > 0) {
		const v = queue.shift()!;
		if (found(v)) {
			const path = [v];
			let w = v;
			while (w !== from) path.unshift((w = prev.get(w)!));
			return path;
		}
		for (const edge of graph.get(v) ?? []) {
			const { to: next, value } = edge;
			if (value && !skip(v, edge) && !prev.has(next)) {
				prev.set(next, v);
				queue.push(next);
			}
		}
	}
	return undefined;
};

/**
 * The lazy edges the root entry's check does not follow, each by its two modules (paths in `packages/causalog/src`,
 * no extension), and only while it is a dynamic `import()`. Nothing else is exempt.
 */
const ROOT_LAZY_EDGES: ReadonlyArray<{ readonly from: string; readonly to: string; readonly why: string }> = [
	{
		from: "Materialize",
		to: "projector/Warm",
		why: "#202 (Q07-3): Materialize.layer loads the warm projector runtime when the layer is built",
	},
];

/** The bare packages the root entry must not load at import time, checked on the built entry (#202). */
const NOT_LOADED_BY_ROOT = ["pgsql-parser", "effect-qb", "effect-wide-event"];

/**
 * The bare specifiers `import "causalog"` resolves, in a fresh Node process inside the package (its built
 * `dist`), recorded by a module resolve hook; `undefined` when the package is not built.
 */
const loadedByRoot = (pkgDir: string): string[] | undefined => {
	if (!existsSync(join(pkgDir, "dist"))) return undefined;
	const probe = [
		`import { registerHooks } from "node:module";`,
		`const seen = new Set();`,
		`registerHooks({ resolve(spec, context, next) { if (!spec.startsWith(".") && !spec.startsWith("node:") && !spec.startsWith("file:") && !spec.startsWith("/")) seen.add(spec); return next(spec, context); } });`,
		`await import("causalog");`,
		`console.log(JSON.stringify([...seen]));`,
	].join("\n");
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: pkgDir, encoding: "utf8" });
	return JSON.parse(out.trim().split("\n").at(-1)!) as string[];
};

const packagesDir = join(root, "packages");
const failures: string[] = [];

for (const pkg of readdirSync(packagesDir).sort()) {
	const srcDir = join(packagesDir, pkg, "src");
	if (!existsSync(srcDir)) continue;
	const graph = buildGraph(srcDir);
	const name = (f: string) => posix(relative(srcDir, f)).replace(/\.tsx?$/, "");
	const show = (c: string[]) => c.map(name).sort().join(", ");

	const all = cycles(graph, false);
	const value = cycles(graph, true);
	console.log(`${pkg}: ${graph.size} modules, ${all.length} cycle(s) counting type imports, ${value.length} of value imports`);
	for (const c of all) console.log(`  cycle (${c.length}): ${show(c)}`);
	for (const c of value) console.log(`  value cycle (${c.length}): ${show(c)}`);

	if (pkg !== "causalog") continue;
	for (const [module, specs] of externals)
		if (module.startsWith(srcDir) && [...specs].some((spec) => spec === "@causalog/sync" || spec.startsWith("@causalog/sync/")))
			failures.push(`${pkg}: ${name(module)} imports @causalog/sync (the core never depends on sync)`);
	const index = join(srcDir, "index.ts");
	const module = (n: string) => join(srcDir, `${n}.ts`);
	for (const allowed of ROOT_LAZY_EDGES) {
		const edge = (graph.get(module(allowed.from)) ?? []).find((e) => e.to === module(allowed.to));
		if (edge === undefined)
			failures.push(`${pkg}: the exempt lazy edge ${allowed.from} -> ${allowed.to} is gone: remove it from ROOT_LAZY_EDGES`);
		else if (!edge.lazy)
			failures.push(`${pkg}: ${allowed.from} imports ${allowed.to} statically; only a dynamic import() is exempt (${allowed.why})`);
		else console.log(`  exempt lazy edge: ${allowed.from} -> ${allowed.to} (${allowed.why})`);
	}
	const exempt = (from: string, edge: Edge) =>
		edge.lazy && ROOT_LAZY_EDGES.some((a) => module(a.from) === from && module(a.to) === edge.to);
	const loaded = loadedByRoot(join(packagesDir, pkg));
	if (loaded === undefined) failures.push(`${pkg}: no dist to import: run \`pnpm build\` first`);
	else
		for (const bare of NOT_LOADED_BY_ROOT) {
			const hit = loaded.filter((spec) => spec === bare || spec.startsWith(`${bare}/`));
			if (hit.length > 0) failures.push(`${pkg}: import "causalog" (dist) loads ${hit.join(", ")}`);
			else console.log(`  import "causalog" (dist) loads no ${bare}`);
		}
	for (const forbidden of ["@effect/sql-pg", "pg", "pgsql-parser", "effect-wide-event", "effect/rpc", "effect-qb"]) {
		const matches = (spec: string) => spec === forbidden || spec.startsWith(`${forbidden}/`);
		const path = valuePath(graph, index, (v) => [...(externals.get(v) ?? [])].some(matches), exempt);
		if (path)
			failures.push(`${pkg}: index.ts reaches ${forbidden} by value imports: ${path.map(name).join(" -> ")} -> ${forbidden}`);
		else console.log(`  index.ts reaches no ${forbidden}`);
	}
	const pkgJson = JSON.parse(readFileSync(join(packagesDir, pkg, "package.json"), "utf8")) as { exports: Record<string, unknown> };
	for (const [subpath, target] of Object.entries(pkgJson.exports)) {
		if (subpath === "./package.json" || subpath === ".") continue;
		// `exports` maps a subpath to a string, `{ types, import, … }`, or per format `{ import: { types }, require: … }`.
		const t = target as { types?: string; import?: { types?: string } | string };
		const types =
			typeof target === "string" ? target : (t.types ?? (typeof t.import === "object" ? t.import.types : t.import));
		if (!types) continue;
		const entry = join(srcDir, types.replace(/^\.\/dist\//, "").replace(/\.d\.ts$/, ".ts"));
		if (!existsSync(entry)) {
			failures.push(`${pkg}: no source ${name(entry)} for the entry ${subpath}`);
			continue;
		}
		let clean = true;
		for (const driver of ["@effect/sql-pg", "pg", "@effect/sql-sqlite-node", "effect-qb"]) {
			const matches = (spec: string) => spec === driver || spec.startsWith(`${driver}/`);
			const path = valuePath(graph, entry, (v) => [...(externals.get(v) ?? [])].some(matches));
			if (path) {
				clean = false;
				failures.push(`${pkg}: the entry ${subpath} reaches ${driver} by value imports: ${path.map(name).join(" -> ")} -> ${driver}`);
			}
		}
		if (clean) console.log(`  ${subpath} (${name(entry)}) reaches no SQL driver and no effect-qb`);
	}
}

if (failures.length > 0) {
	console.error("\nimport-cycles: failed");
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log("\nimport-cycles: ok");
