#!/usr/bin/env node
/**
 * api-members: every public name of every published package, the members of its namespaces and the kit's
 * included, and the TypeScript blocks in their comments, type-checked in memory.
 *
 *   node scripts/api-members.ts [--json]                    the member list (a summary per package without --json)
 *   node scripts/api-members.ts --package <name> ...        only these packages (repeat the flag)
 *   node scripts/api-members.ts --root <dir>                only the package in <dir> (a fixture)
 *   node scripts/api-members.ts --examples                  also find every fenced `ts` block in the packages'
 *                                                           comments and type-check it
 *   node scripts/api-members.ts --planted <file>            also type-check <file> as a block of each listed
 *                                                           package (repeat the flag)
 *
 * The walk is `api-report.ts`'s, and that script imports it, so the report and this list cannot disagree. For
 * each subpath of a package's `exports` (except `./package.json`), the entry's `dist/<x>.d.ts|.js` is mapped back to
 * `src/<x>.ts`, and the TypeScript compiler, with the package's `tsconfig.json`, lists every export reachable from
 * it. An export that is a namespace (`export * as Sync from …`, `namespace X {}`) is opened: each of its members
 * is listed as `Sync.layerHub`, one level deep. The core's kit (`Model.Kit`, what `Model.kit(registry)` returns) is
 * listed under the root entry as `kit.<path>`, its nested objects opened (`kit.Command.make`).
 *
 * Each member carries its kind, whether it is callable (a value with a call signature: a function, a
 * function-valued constant or kit property; never a class, a type, or a member of a namespace the entry exports as
 * types only, as the core's root does `Rule`), whether its entry is internal (`INTERNAL`: listed, not public API),
 * and its declaring file and line (relative to the repository root). Two names with the same file and line are one
 * declaration (`JsonLogic.evaluate` from `.` and `evaluate` from `./JsonLogic`).
 *
 * Examples: every fenced ` ```ts ` block in a comment of a package's `src` (tests excluded) is a block. A block
 * whose nearest line above is `**Example** (A title)`, in a member's own comment, is that member's example. Every
 * block is type-checked as an application's module: written in memory beside the package (never on disk), with the
 * package's `tsconfig.json` and the `@causalog/source` condition, so it imports `causalog`, its subpaths and the
 * other packages by name and reads their source, with no build. The one relative import that resolves is
 * `./library.js`: the guide's model (`scripts/fixtures/library.ts`, which re-exports `examples/getting-started/src`).
 *
 * `--json` prints `{ members: [{ package, entry, name, kind, callable, internal, file, line, examples? }],
 * blocks?: [{ package, file, line, member, diagnostics: [{ message, code, line }] }] }`; `examples` and `blocks`
 * come with `--examples` (and `blocks` with `--planted`). Without `--json` it prints a count per package, and with
 * `--examples` the blocks that do not compile. It exits 0 unless the walk itself fails.
 *
 * Plain Node (>= 22.18 strips the types); uses the root `typescript` dev dependency.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const root = resolve(import.meta.dirname, "..");

/** The guide's model, as an example imports it (`./library.js`). */
export const libraryFile = join(root, "scripts", "fixtures", "library.ts");

/** Per package, the entry subpaths that are internal: listed, not public API, not budgeted. */
export const INTERNAL: Record<string, ReadonlyArray<string>> = {
	"causalog": ["./internal"],
	"@causalog/projection": ["./internal"],
	"@causalog/projection-postgres": ["./internal"],
};

/** Per package, a kit listed as members: the interface (a namespace's member, in an entry) and the prefix. */
const KITS: Record<string, { entry: string; namespace: string; type: string; prefix: string }> = {
	"causalog": { entry: ".", namespace: "Model", type: "Kit", prefix: "kit" },
};

export const posix = (p: string) => p.split(sep).join("/");
export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const fromRoot = (file: string) => posix(relative(root, file));

export type Entry = { subpath: string; source: string };

export type Diagnostic = { message: string; code: number; line: number };

export type Block = {
	package: string;
	file: string;
	line: number;
	member: string | null;
	diagnostics: Diagnostic[];
};

export type Member = {
	package: string;
	entry: string;
	name: string;
	kind: string;
	callable: boolean;
	internal: boolean;
	file: string;
	line: number;
	examples?: Block[];
};

/** A member as the walk finds it: its declarations besides, for the report and the examples. */
export type Found = Member & { declarations: ReadonlyArray<ts.Declaration>; topLevel: boolean };

export type Loaded = {
	name: string;
	dir: string;
	entries: Entry[];
	options: ts.CompilerOptions;
	program: ts.Program;
	checker: ts.TypeChecker;
};

/** Package directories listed by `pnpm-workspace.yaml`'s `packages:` block. */
export const workspacePackages = (): string[] => {
	const lines = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").split("\n");
	const globs: string[] = [];
	let inPackages = false;
	for (const line of lines) {
		if (/^\S/.test(line)) inPackages = /^packages:\s*$/.test(line);
		else if (inPackages) {
			const m = /^\s+-\s+["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
			if (m) globs.push(m[1]!);
		}
	}
	const dirs: string[] = [];
	for (const glob of globs) {
		if (glob.startsWith("!")) continue;
		if (glob.endsWith("/*")) {
			const base = join(root, glob.slice(0, -2));
			if (!existsSync(base)) continue;
			for (const d of readdirSync(base, { withFileTypes: true }))
				if (d.isDirectory()) dirs.push(join(base, d.name));
		} else if (!glob.includes("*")) dirs.push(join(root, glob));
		else throw new Error(`api-members: unsupported workspace glob ${glob}`);
	}
	return dirs.filter((d) => existsSync(join(d, "package.json"))).sort();
};

/** `./dist/x.d.ts` (or `.js`, `.cjs`, `.mjs`) → `src/x.ts`. */
const sourceOf = (pkgDir: string, target: string): string => {
	const rel = target
		.replace(/^\.\//, "")
		.replace(/^dist\//, "src/")
		.replace(/\.d\.[cm]?ts$|\.[cm]?js$/, ".ts");
	const abs = join(pkgDir, rel);
	if (!existsSync(abs)) throw new Error(`api-members: ${fromRoot(pkgDir)}: no source ${rel} for ${target}`);
	return abs;
};

const firstTarget = (value: unknown): string | undefined => {
	if (typeof value === "string") return value;
	if (value && typeof value === "object") {
		const o = value as Record<string, unknown>;
		for (const key of ["types", "import", "default", "require"]) {
			const t = firstTarget(o[key]);
			if (t) return t;
		}
	}
	return undefined;
};

const entriesOf = (pkgDir: string, pkg: Record<string, unknown>): Entry[] => {
	const exp = pkg["exports"];
	const map: Record<string, unknown> =
		exp === undefined
			? { ".": pkg["types"] ?? pkg["main"] }
			: typeof exp === "string" || !Object.keys(exp as object).some((k) => k.startsWith("."))
				? { ".": exp }
				: (exp as Record<string, unknown>);
	const entries: Entry[] = [];
	for (const [subpath, value] of Object.entries(map)) {
		// A pattern (`./types/*`, every module's declarations) has no one source: the report lists it as internal.
		if (subpath === "./package.json" || subpath.includes("*")) continue;
		const target = firstTarget(value);
		if (!target || target.endsWith(".json")) continue;
		entries.push({ subpath, source: sourceOf(pkgDir, target) });
	}
	return entries.sort((a, b) => cmp(a.subpath, b.subpath));
};

/** The package's compiler options (its `tsconfig.json`, or strict NodeNext), for a program that emits nothing. */
const optionsOf = (pkgDir: string): ts.CompilerOptions => {
	const tsconfig = join(pkgDir, "tsconfig.json");
	let options: ts.CompilerOptions = { strict: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
	if (existsSync(tsconfig)) {
		const parsed = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, {
			...ts.sys,
			onUnRecoverableConfigFileDiagnostic: (d) => {
				throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
			},
		});
		if (parsed) options = parsed.options;
	}
	return { ...options, noEmit: true, incremental: false, composite: false, tsBuildInfoFile: undefined, skipLibCheck: true };
};

/**
 * The files every package's program has parsed, shared between the programs of one run: the packages read the same
 * `effect` declarations and each other's sources, so each is parsed once (the TypeScript language service shares
 * them the same way). Keyed by path and the options that change a parse.
 */
const parsed = new Map<string, ts.SourceFile>();

const sharedHost = (options: ts.CompilerOptions): ts.CompilerHost => {
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreate) => {
		const o = typeof languageVersionOrOptions === "object" ? languageVersionOrOptions : { languageVersion: languageVersionOrOptions };
		const key = `${fileName}\u0000${o.languageVersion}\u0000${o.impliedNodeFormat ?? ""}\u0000${o.jsDocParsingMode ?? ""}`;
		const hit = parsed.get(key);
		if (hit !== undefined) return hit;
		const sf = getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreate);
		if (sf !== undefined) parsed.set(key, sf);
		return sf;
	};
	return host;
};

/** The package in `pkgDir`, its entries and a program over them; `undefined` when it has no entry. */
export const loadPackage = (pkgDir: string): Loaded | undefined => {
	const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
	const entries = entriesOf(pkgDir, pkg);
	if (entries.length === 0) return undefined;
	const options = optionsOf(pkgDir);
	const program = ts.createProgram({ rootNames: entries.map((e) => e.source), options, host: sharedHost(options) });
	return { name: String(pkg["name"]), dir: pkgDir, entries, options, program, checker: program.getTypeChecker() };
};

const KIND: Partial<Record<ts.SyntaxKind, string>> = {
	[ts.SyntaxKind.ClassDeclaration]: "class",
	[ts.SyntaxKind.InterfaceDeclaration]: "interface",
	[ts.SyntaxKind.TypeAliasDeclaration]: "type",
	[ts.SyntaxKind.FunctionDeclaration]: "function",
	[ts.SyntaxKind.EnumDeclaration]: "enum",
	[ts.SyntaxKind.ModuleDeclaration]: "namespace",
	[ts.SyntaxKind.SourceFile]: "namespace",
	[ts.SyntaxKind.VariableDeclaration]: "const",
	[ts.SyntaxKind.PropertySignature]: "property",
	[ts.SyntaxKind.MethodSignature]: "method",
};

export const kindOf = (d: ts.Declaration): string => {
	if (ts.isVariableDeclaration(d)) {
		const flags = ts.getCombinedNodeFlags(d);
		return flags & ts.NodeFlags.Const ? "const" : flags & ts.NodeFlags.Let ? "let" : "var";
	}
	return KIND[d.kind] ?? ts.SyntaxKind[d.kind];
};

const resolveAlias = (checker: ts.TypeChecker, s: ts.Symbol) => (s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);

/** Whether the export is type-only (`export type { X }`, `export type * as X`). */
const typeOnly = (s: ts.Symbol) =>
	(s.declarations ?? []).length > 0 && (s.declarations ?? []).every((d) => ts.isTypeOnlyImportOrExportDeclaration(d));

const isNamespace = (s: ts.Symbol) => (s.declarations ?? []).some((d) => ts.isSourceFile(d) || ts.isModuleDeclaration(d));

/** Callable: a value (not a class) whose type has a call signature. */
const callableOf = (checker: ts.TypeChecker, s: ts.Symbol): boolean => {
	if (!(s.flags & ts.SymbolFlags.Value) || s.flags & ts.SymbolFlags.Class) return false;
	if (s.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Method)) return true;
	return checker.getTypeOfSymbol(s).getCallSignatures().length > 0;
};

/** The declaration a member's file and line name: its value's, else its first. */
const mainDeclaration = (s: ts.Symbol): ts.Declaration | undefined => s.valueDeclaration ?? s.declarations?.[0];

const where = (d: ts.Declaration | undefined): { file: string; line: number } => {
	if (d === undefined) return { file: "", line: 0 };
	const sf = d.getSourceFile();
	const at = ts.isSourceFile(d) ? 0 : d.getStart(sf);
	return { file: fromRoot(sf.fileName), line: sf.getLineAndCharacterOfPosition(at).line + 1 };
};

const kindsOf = (declarations: ReadonlyArray<ts.Declaration>) => [...new Set(declarations.map(kindOf))].sort().join(" + ") || "unknown";

/** The kit's members, `kit.<path>`, its nested objects opened (not classes, schemas or type parameters). */
const kitMembers = (
	loaded: Loaded,
	entry: string,
	internal: boolean,
	kit: ts.Symbol,
	prefix: string,
): Found[] => {
	const { checker } = loaded;
	const inPackage = (d: ts.Declaration) => {
		const file = d.getSourceFile().fileName;
		return !file.includes("/node_modules/") && posix(resolve(file)).startsWith(`${posix(loaded.dir)}/`);
	};
	const out: Found[] = [];
	const visit = (type: ts.Type, path: string, depth: number) => {
		for (const p of checker.getPropertiesOfType(type)) {
			const declarations = (p.declarations ?? []).filter(inPackage);
			if (declarations.length === 0) continue;
			const name = `${path}.${p.name}`;
			const propType = checker.getTypeOfSymbol(p);
			const d = mainDeclaration(p);
			out.push({
				package: loaded.name,
				entry,
				name,
				kind: kindsOf(declarations),
				callable: propType.getCallSignatures().length > 0,
				internal,
				...where(d),
				declarations,
				topLevel: false,
			});
			const typeNode = d && (ts.isPropertySignature(d) ? d.type : undefined);
			const opaque =
				typeNode === undefined ||
				ts.isTypeQueryNode(typeNode) ||
				propType.flags & ts.TypeFlags.TypeParameter ||
				(propType.symbol?.flags ?? 0) & ts.SymbolFlags.Class;
			if (!opaque && depth < 3) visit(propType, name, depth + 1);
		}
	};
	visit(checker.getDeclaredTypeOfSymbol(kit), prefix, 1);
	return out;
};

/** Every member of the package: per entry, each export, then each member of a namespace export, then the kit. */
export const membersOf = (loaded: Loaded): Found[] => {
	const { checker, program, name } = loaded;
	const internal = new Set(INTERNAL[name] ?? []);
	const out: Found[] = [];
	for (const entry of loaded.entries) {
		const sf = program.getSourceFile(entry.source);
		const moduleSymbol = sf && checker.getSymbolAtLocation(sf);
		if (!moduleSymbol) throw new Error(`api-members: ${name}: cannot read ${entry.source}`);
		const isInternal = internal.has(entry.subpath);
		for (const exported of checker.getExportsOfModule(moduleSymbol)) {
			const target = resolveAlias(checker, exported);
			const declarations = target.declarations ?? [];
			const typesOnly = typeOnly(exported);
			out.push({
				package: name,
				entry: entry.subpath,
				name: exported.name,
				kind: kindsOf(declarations),
				callable: !typesOnly && callableOf(checker, target),
				internal: isInternal,
				...where(mainDeclaration(target)),
				declarations,
				topLevel: true,
			});
			if (!isNamespace(target)) continue;
			for (const m of checker.getExportsOfModule(target)) {
				const t = resolveAlias(checker, m);
				const ds = t.declarations ?? [];
				// A class merged with a namespace has a synthetic `prototype`: no declaration, not a name anyone writes.
				if (ds.length === 0) continue;
				out.push({
					package: name,
					entry: entry.subpath,
					name: `${exported.name}.${m.name}`,
					kind: kindsOf(ds),
					callable: !typesOnly && !typeOnly(m) && callableOf(checker, t),
					internal: isInternal,
					...where(mainDeclaration(t)),
					declarations: ds,
					topLevel: false,
				});
			}
		}
		const kit = KITS[name];
		if (kit?.entry === entry.subpath) {
			const ns = checker.getExportsOfModule(moduleSymbol).find((s) => s.name === kit.namespace);
			const kitSymbol = ns && checker.getExportsOfModule(resolveAlias(checker, ns)).find((s) => s.name === kit.type);
			if (kitSymbol === undefined) throw new Error(`api-members: ${name}: no ${kit.namespace}.${kit.type} in ${entry.subpath}`);
			out.push(...kitMembers(loaded, entry.subpath, isInternal, resolveAlias(checker, kitSymbol), kit.prefix));
		}
	}
	return out;
};

// ── Blocks ───────────────────────────────────────────────────────────────────────────────────

const FENCE = /^\s*\*\s*```(ts|typescript)\s*$/;
const CLOSE = /^\s*\*\s*```\s*$/;
const strip = (line: string) => line.replace(/^\s*\*( |$)/, "");

type Found_Block = { file: string; line: number; text: string; example: boolean };

/** The `.ts` files of a package's `src`, tests excluded. */
const sourceFiles = (dir: string): string[] => {
	const out: string[] = [];
	const visit = (d: string) => {
		if (!existsSync(d)) return;
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const path = join(d, e.name);
			if (e.isDirectory()) {
				if (e.name !== "test" && e.name !== "node_modules") visit(path);
			} else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts")) out.push(path);
		}
	};
	visit(join(dir, "src"));
	return out.sort();
};

/** The fenced `ts` blocks in a file's comments: the fence's line, the body, and whether an `**Example**` line heads it. */
const blocksIn = (file: string): Found_Block[] => {
	const lines = readFileSync(file, "utf8").split("\n");
	const out: Found_Block[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (!FENCE.test(lines[i]!)) continue;
		let end = i + 1;
		while (end < lines.length && !CLOSE.test(lines[end]!) && !lines[end]!.includes("*/")) end++;
		let above = i - 1;
		while (above >= 0 && strip(lines[above]!).trim() === "" && /^\s*\*/.test(lines[above]!)) above--;
		const example = above >= 0 && /^\s*\*\s*\*\*Example\*\*/.test(lines[above]!);
		out.push({ file, line: i + 1, text: `${lines.slice(i + 1, end).map(strip).join("\n")}\n`, example });
		i = end;
	}
	return out;
};

/**
 * The lines (1-based, inclusive) of the declaration's own `/** … *\/` comment: the last one before it, with no blank
 * line between them (a module's header, above a declaration with no comment of its own, is nobody's).
 */
const ownComment = (d: ts.Declaration): { file: string; from: number; to: number } | undefined => {
	const node: ts.Node = ts.isVariableDeclaration(d) && ts.isVariableStatement(d.parent.parent) ? d.parent.parent : d;
	if (ts.isSourceFile(node)) return undefined;
	const sf = node.getSourceFile();
	const ranges = (ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? []).filter((r) => sf.text.startsWith("/**", r.pos));
	const last = ranges.at(-1);
	if (last === undefined) return undefined;
	// Between the comment and the declaration: line comments (`// eslint-disable-next-line …`), never a blank line.
	const between = sf.text.slice(last.end, node.getStart(sf)).split("\n");
	if (between.slice(1, -1).some((line) => !/^\s*\/\//.test(line))) return undefined;
	return {
		file: resolve(sf.fileName),
		from: sf.getLineAndCharacterOfPosition(last.pos).line + 1,
		to: sf.getLineAndCharacterOfPosition(last.end).line + 1,
	};
};

/**
 * Type-checks `files` (path to text) as an application's modules beside the package: its options, the source
 * condition, every other file read from disk, and `./library.js` resolved to the guide's model. Per file, its
 * diagnostics.
 */
const typeCheck = (loaded: Loaded, files: ReadonlyMap<string, string>): Map<string, Diagnostic[]> => {
	const options: ts.CompilerOptions = {
		...loaded.options,
		customConditions: ["@causalog/source"],
		noEmit: true,
		declaration: false,
		declarationMap: false,
		sourceMap: false,
		// The guide's model (`./library.js`) and the other packages' sources sit outside the package.
		rootDir: undefined,
		outDir: undefined,
	};
	const host = sharedHost(options);
	const fileExists = host.fileExists.bind(host);
	const readFile = host.readFile.bind(host);
	const getSourceFile = host.getSourceFile.bind(host);
	host.fileExists = (path) => files.has(resolve(path)) || fileExists(path);
	host.readFile = (path) => files.get(resolve(path)) ?? readFile(path);
	host.getSourceFile = (path, languageVersion, onError, shouldCreate) => {
		const text = files.get(resolve(path));
		return text === undefined ? getSourceFile(path, languageVersion, onError, shouldCreate) : ts.createSourceFile(path, text, languageVersion, true);
	};
	const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), (f) => host.getCanonicalFileName(f), options);
	host.resolveModuleNameLiterals = (literals, containingFile, redirected, opts, containingSourceFile) =>
		literals.map((literal) =>
			files.has(resolve(containingFile)) && literal.text === "./library.js"
				? { resolvedModule: { resolvedFileName: libraryFile, extension: ts.Extension.Ts, isExternalLibraryImport: false } }
				: ts.resolveModuleName(
						literal.text,
						containingFile,
						opts,
						host,
						cache,
						redirected,
						ts.getModeForUsageLocation(containingSourceFile, literal, opts),
					),
		);
	const program = ts.createProgram({ rootNames: [...files.keys()], options, host });
	return new Map(
		[...files.keys()].map((path) => {
			const sf = program.getSourceFile(path)!;
			const diagnostics = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)];
			return [
				path,
				diagnostics.map((d) => ({
					message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
					code: d.code,
					line: d.start === undefined ? 0 : sf.getLineAndCharacterOfPosition(d.start).line + 1,
				})),
			];
		}),
	);
};

/**
 * The package's blocks (its comments', and each planted file as one of its blocks), type-checked; each member's
 * examples set on it.
 */
export const checkBlocks = (loaded: Loaded, members: Found[], options: { examples: boolean; planted: ReadonlyArray<string> }): Block[] => {
	const found = options.examples ? sourceFiles(loaded.dir).flatMap(blocksIn) : [];
	const virtualDir = join(loaded.dir, ".api-members");
	const files = new Map<string, string>();
	const at = new Map<string, { block: Block; offset: number }>();

	// Each declaration's own comment, so a block under an **Example** line finds its members.
	const comments = members.flatMap((m) =>
		m.declarations.flatMap((d) => {
			const c = ownComment(d);
			return c === undefined ? [] : [{ ...c, member: m }];
		}),
	);

	const blocks: Block[] = [];
	for (const b of found) {
		const member = b.example
			? comments.filter((c) => c.file === resolve(b.file) && c.from <= b.line && b.line <= c.to).map((c) => c.member)
			: [];
		const block: Block = { package: loaded.name, file: fromRoot(b.file), line: b.line, member: member[0]?.name ?? null, diagnostics: [] };
		const path = join(virtualDir, `${fromRoot(b.file).replace(/[^A-Za-z0-9]+/g, "_")}.${b.line}.ts`);
		files.set(path, b.text);
		at.set(path, { block, offset: b.line });
		blocks.push(block);
		for (const m of new Set(member)) (m.examples ??= []).push(block);
	}
	options.planted.forEach((file, i) => {
		const block: Block = { package: loaded.name, file: resolve(file), line: 1, member: null, diagnostics: [] };
		const path = join(virtualDir, `planted-${i}-${basename(file).replace(/\.[cm]?[jt]s$/, "")}.ts`);
		files.set(path, readFileSync(file, "utf8"));
		at.set(path, { block, offset: 0 });
		blocks.push(block);
	});
	if (options.examples) for (const m of members) m.examples ??= [];
	if (files.size === 0) return blocks;

	for (const [path, diagnostics] of typeCheck(loaded, files)) {
		const { block, offset } = at.get(path)!;
		block.diagnostics = diagnostics.map((d) => ({ ...d, line: d.line + offset }));
	}
	return blocks;
};

// ── The command line ─────────────────────────────────────────────────────────────────────────

/** The member list of the packages, as `--json` prints it. */
export const listMembers = (options: {
	root?: string;
	packages?: ReadonlyArray<string>;
	examples?: boolean;
	planted?: ReadonlyArray<string>;
}): { members: Member[]; blocks?: Block[] } => {
	const dirs = options.root !== undefined ? [resolve(options.root)] : workspacePackages();
	const nameOf = (dir: string) => String((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>)["name"]);
	const wanted = options.packages ?? [];
	for (const w of wanted)
		if (!dirs.some((d) => nameOf(d) === w)) throw new Error(`api-members: no published package ${w}`);
	const members: Member[] = [];
	const blocks: Block[] = [];
	const withBlocks = options.examples === true || (options.planted ?? []).length > 0;
	// One package at a time: a program per package, dropped before the next.
	for (const dir of dirs) {
		if (wanted.length > 0 && !wanted.includes(nameOf(dir))) continue;
		const l = loadPackage(dir);
		if (l === undefined) continue;
		const found = membersOf(l);
		if (withBlocks) blocks.push(...checkBlocks(l, found, { examples: options.examples === true, planted: options.planted ?? [] }));
		members.push(
			...found.map(({ declarations: _d, topLevel: _t, ...m }) => (options.examples === true ? { ...m, examples: m.examples ?? [] } : m)),
		);
	}
	return withBlocks ? { members, blocks } : { members };
};

const main = () => {
	const argv = process.argv.slice(2);
	const values = (flag: string) => argv.flatMap((a, i) => (a === flag && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
	const known = new Set(["--json", "--examples", "--root", "--package", "--planted"]);
	for (let i = 0; i < argv.length; i++) {
		if (!known.has(argv[i]!)) {
			console.error(`api-members: unknown argument ${argv[i]}\nusage: see the header of scripts/api-members.ts`);
			process.exit(2);
		}
		if (["--root", "--package", "--planted"].includes(argv[i]!)) i++;
	}
	const rootDir = values("--root")[0];
	const listing = listMembers({
		...(rootDir === undefined ? {} : { root: rootDir }),
		packages: values("--package"),
		examples: argv.includes("--examples"),
		planted: values("--planted"),
	});
	if (argv.includes("--json")) {
		process.stdout.write(`${JSON.stringify(listing, null, "\t")}\n`);
		return;
	}
	const packages = [...new Set(listing.members.map((m) => m.package))];
	for (const p of packages) {
		const open = listing.members.filter((m) => m.package === p && !m.internal);
		const callable = open.filter((m) => m.callable);
		const withExample = callable.filter((m) => (m.examples ?? []).length > 0);
		console.log(
			`api-members: ${p}: ${open.length} members, ${callable.length} callable${listing.blocks === undefined ? "" : `, ${withExample.length} with an example`}`,
		);
	}
	for (const b of listing.blocks ?? [])
		for (const d of b.diagnostics) console.log(`  ${b.file}:${d.line}: ${d.message.split("\n")[0]}`);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
