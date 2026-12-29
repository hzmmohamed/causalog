#!/usr/bin/env node
/**
 * docs-site: the generated half of the documentation site (`docs-site/`, DOC01; design in
 * `docs/architecture/release.md` §5).
 *
 *   node scripts/docs-site.ts reference   write `docs-site/reference/` from the packages' source and comments,
 *                                         `api/errors.md` and `docs/spec/*.md` (run by `pnpm docs:build`)
 *   node scripts/docs-site.ts examples    extract every code block marked as an example and type-check it
 *   node scripts/docs-site.ts examples --root <dir>
 *                                         the same check, on the comments of the package in <dir> only (a fixture)
 *
 * Reference: one page per entry section of each API report (internal entries included), written from the
 * member list (`api-members.ts`'s walk, in its order): per member a `##` section with the name in backticks, its
 * kind and declaring line, its signature in a `ts` block (a function's or a type's declaration as written, with
 * no body; a const function as a function; a value's type from the checker as a node, untruncated and broken
 * across lines; a class's heritage, constructor and public members, so an error shows its fields; a type the
 * checker writes as `import("<path>")` named by the specifier a reader imports, never a path of this machine),
 * then its own doc comment, `{@link}`s written as code and `<` escaped outside fenced and indented code, inside
 * `::: v-pre`, so VitePress never reads a comment as HTML or Vue. The core's root page links the error
 * catalogue. The error catalogue and each spec are copied with a frontmatter title; links that point outside the
 * copied file (to the repository) are rewritten to GitHub, so the site's dead-link check stays strict for its own
 * pages. The folder is generated, so it is git-ignored.
 *
 * Examples: a fenced block whose info string is `ts example` (or `typescript example`) is an example.
 * Each is written to `packages/causalog/examples/docs/<page>.<n>.ts` (git-ignored, outside the
 * published `files`) and the whole set is type-checked with `tsgo -p examples.tsconfig.json`. An example
 * imports the library by its package name (`causalog`, `causalog/memory`, …), as a reader
 * would, so it checks against the built `dist` (run `pnpm build` first). A `ts` (or `typescript`) block
 * without the marker on a page of the site fails the check (DX-8): a page's TypeScript is either included
 * from `examples/` with `<<<` or a checked example; write output and pseudo-code as `text`.
 *
 * Each package's README, and the `AGENTS.md` the core ships, are checked the same way from the package
 * itself (DX-10): their examples are written to `packages/<dir>/build/docs-examples/` (git-ignored) with a
 * generated `tsconfig.json`, so they resolve against that package's own dependencies, as in a project that
 * installed it with its peers, as application code (no declaration emit).
 *
 * The packages' comments are checked too, through `scripts/api-members.ts --examples`: every fenced ` ```ts `
 * block in a comment of a package's `src` is type-checked in memory as an application's module, against the
 * source (no build). A member's example (a block under its `**Example**` line) that does not compile fails the
 * check; it never fails on a member without one (the example parts' tests require those). Per package it prints
 * how many callable members have an example, and how many blocks outside an `**Example**` line do not compile
 * yet (`node scripts/api-members.ts --examples` lists them).
 *
 * Plain Node (>= 22.18 strips the types); no dependencies beyond the root dev dependencies.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import ts from "typescript";

import { type Found, listMembers, loadPackage, membersOf, workspacePackages } from "./api-members.ts";

const root = resolve(import.meta.dirname, "..");
const site = join(root, "docs-site");
const referenceDir = join(site, "reference");
const pkgDir = join(root, "packages", "causalog");
const examplesOut = join(pkgDir, "examples", "docs");
const repoBlob = "https://github.com/hzmmohamed/causalog/blob/main";

const posix = (p: string) => p.split(sep).join("/");

/** Rewrite relative links in `text` (a file at `sourceRel`, relative to the root) to GitHub. */
const rewriteLinks = (text: string, sourceRel: string): string =>
	text.replace(/\]\(([^)\s]+)\)/g, (whole, target: string) => {
		if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) return whole;
		const [path, hash] = target.split("#", 2);
		const resolved = posix(relative(root, resolve(root, dirname(sourceRel), path)));
		return `](${repoBlob}/${resolved}${hash === undefined ? "" : `#${hash}`})`;
	});

const firstHeading = (text: string, fallback: string) => /^#\s+(.+)$/m.exec(text)?.[1]?.replace(/`/g, "") ?? fallback;

type Page = { file: string; title: string; source: string; section: string };

/** An entry section of an API report: the package, the subpath, whether it is internal. */
type ReportEntry = { pkg: string; subpath: string; internal: boolean; file: string };

/** The page of an entry: `causalog` "." is `causalog.md`, `@causalog/sync` "./hub" `causalog-sync-hub.md`. */
const pageOf = (pkg: string, subpath: string): string =>
	`${pkg.replace(/^@/, "").replace(/\//g, "-")}${subpath === "." ? "" : `-${subpath.slice(2).replace(/\//g, "-")}`}.md`;

/** Every entry section of every API report, in the reports' order: the pages the reference has. */
const reportEntries = (): ReportEntry[] => {
	const reports = readdirSync(join(root, "api"))
		.filter((f) => f.endsWith(".api.md"))
		.sort();
	if (reports.length === 0) throw new Error("no api/*.api.md: run `pnpm api-report` first");
	return reports.flatMap((f) => {
		const text = readFileSync(join(root, "api", f), "utf8");
		const pkg = /^# API report: `([^`]+)`/m.exec(text)?.[1];
		if (pkg === undefined) throw new Error(`docs-site: api/${f} has no title`);
		return [...text.matchAll(/^## `(\.[^`]*)`\n\nSource: [^\n]*/gm)].map((m) => ({
			pkg,
			subpath: m[1]!,
			internal: m[0].includes("internal (not public API"),
			file: pageOf(pkg, m[1]!),
		}));
	});
};

// ── A member's section ──────────────────────────────────────────────────────────────────────

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
const NO_TRUNCATION = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinitionOutsideCurrentScope;
/** The checker's type nodes: untruncated, and object types over several lines, so the printer breaks long types. */
const NODE_FLAGS =
	ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope | ts.NodeBuilderFlags.MultilineObjectLiterals;

/** A parameter as a declaration writes it: a default value makes it optional, and is not shown. */
const declaredParameter = (p: ts.ParameterDeclaration): ts.ParameterDeclaration =>
	p.initializer === undefined
		? p
		: ts.factory.updateParameterDeclaration(p, p.modifiers, p.dotDotDotToken, p.name, p.questionToken ?? ts.factory.createToken(ts.SyntaxKind.QuestionToken), p.type, undefined);

const declareOnly = (modifiers: ts.NodeArray<ts.ModifierLike> | undefined): ts.ModifierLike[] => [
	ts.factory.createModifier(ts.SyntaxKind.DeclareKeyword),
	...(modifiers ?? []).filter(
		(m) => m.kind !== ts.SyntaxKind.ExportKeyword && m.kind !== ts.SyntaxKind.DefaultKeyword && m.kind !== ts.SyntaxKind.DeclareKeyword,
	),
];

const withoutExport = (modifiers: ts.NodeArray<ts.ModifierLike> | undefined): ts.ModifierLike[] =>
	(modifiers ?? []).filter(
		(m) => m.kind !== ts.SyntaxKind.ExportKeyword && m.kind !== ts.SyntaxKind.DefaultKeyword && m.kind !== ts.SyntaxKind.DeclareKeyword,
	);

const isPrivate = (member: ts.ClassElement): boolean =>
	(member.name !== undefined && ts.isPrivateIdentifier(member.name)) ||
	(ts.canHaveModifiers(member) &&
		(ts.getModifiers(member) ?? []).some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword));

/**
 * A class as a reader writes it: its heritage, its constructor (the checker's, when the class declares none, so a
 * class built by `Schema.TaggedError` or `Data.TaggedError` shows the fields it takes) and its public members, with
 * no bodies.
 */
const classSignature = (checker: ts.TypeChecker, d: ts.ClassDeclaration): string => {
	const sf = d.getSourceFile();
	const members: ts.ClassElement[] = [];
	for (const member of d.members) {
		if (isPrivate(member) || ts.isClassStaticBlockDeclaration(member) || ts.isSemicolonClassElement(member)) continue;
		if (ts.isMethodDeclaration(member))
			members.push(ts.factory.updateMethodDeclaration(member, member.modifiers, member.asteriskToken, member.name, member.questionToken, member.typeParameters, member.parameters, member.type ?? returnTypeNode(checker, member), undefined));
		else if (ts.isGetAccessorDeclaration(member))
			members.push(ts.factory.updateGetAccessorDeclaration(member, member.modifiers, member.name, member.parameters, member.type ?? returnTypeNode(checker, member), undefined));
		else if (ts.isSetAccessorDeclaration(member))
			members.push(ts.factory.updateSetAccessorDeclaration(member, member.modifiers, member.name, member.parameters, undefined));
		else if (ts.isConstructorDeclaration(member))
			members.push(ts.factory.updateConstructorDeclaration(member, member.modifiers, member.parameters, undefined));
		else if (ts.isPropertyDeclaration(member)) {
			const type = member.type ?? typeNodeOf(checker, member);
			members.push(ts.factory.updatePropertyDeclaration(member, member.modifiers, member.name, member.questionToken ?? member.exclamationToken, type, undefined));
		} else members.push(member);
	}
	if (!d.members.some(ts.isConstructorDeclaration)) {
		const symbol = d.name === undefined ? undefined : checker.getSymbolAtLocation(d.name);
		const signatures = symbol === undefined ? [] : checker.getTypeOfSymbolAtLocation(symbol, d).getConstructSignatures();
		for (const signature of signatures) {
			const node = checker.signatureToSignatureDeclaration(signature, ts.SyntaxKind.Constructor, d, NODE_FLAGS);
			if (node !== undefined && ts.isConstructorDeclaration(node)) members.unshift(ts.factory.updateConstructorDeclaration(node, undefined, node.parameters, undefined));
		}
	}
	const node = ts.factory.updateClassDeclaration(d, declareOnly(d.modifiers), d.name, d.typeParameters, d.heritageClauses, members);
	return printer.printNode(ts.EmitHint.Unspecified, node, sf);
};

const typeNodeOf = (checker: ts.TypeChecker, d: ts.Declaration): ts.TypeNode | undefined =>
	checker.typeToTypeNode(checker.getTypeAtLocation(d), d, NODE_FLAGS);

const returnTypeNode = (checker: ts.TypeChecker, d: ts.SignatureDeclaration): ts.TypeNode | undefined => {
	const signature = checker.getSignatureFromDeclaration(d);
	return signature === undefined
		? undefined
		: checker.typeToTypeNode(checker.getReturnTypeOfSignature(signature), d, NODE_FLAGS);
};

/** A declaration's signature: what it is, written as a declaration with no body or initialiser. */
const signatureOf = (checker: ts.TypeChecker, d: ts.Declaration, name: string): string | undefined => {
	const sf = d.getSourceFile();
	const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, sf);
	if (ts.isFunctionDeclaration(d))
		return print(ts.factory.updateFunctionDeclaration(d, declareOnly(d.modifiers), d.asteriskToken, d.name, d.typeParameters, d.parameters, d.type ?? returnTypeNode(checker, d), undefined));
	if (ts.isVariableDeclaration(d)) {
		const keyword = ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const ? "const" : "let";
		const id = d.name.getText(sf);
		if (d.type !== undefined) return `declare ${keyword} ${id}: ${print(d.type)}`;
		const init = d.initializer;
		// A const function, as a function: its parameters and return type as written, else the checker's.
		if (init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)))
			return print(
				ts.factory.createFunctionDeclaration(
					[ts.factory.createModifier(ts.SyntaxKind.DeclareKeyword)],
					undefined,
					id,
					init.typeParameters,
					init.parameters.map(declaredParameter),
					init.type ?? returnTypeNode(checker, init),
					undefined,
				),
			);
		const type = checker.getTypeAtLocation(d.name);
		const calls = type.getCallSignatures();
		if (calls.length > 0 && type.getProperties().length === 0)
			return calls
				.map((signature) => {
					const node = checker.signatureToSignatureDeclaration(signature, ts.SyntaxKind.FunctionDeclaration, d, NODE_FLAGS);
					return node !== undefined && ts.isFunctionDeclaration(node)
						? print(ts.factory.updateFunctionDeclaration(node, [ts.factory.createModifier(ts.SyntaxKind.DeclareKeyword)], undefined, ts.factory.createIdentifier(id), node.typeParameters, node.parameters, node.type, undefined))
						: `declare ${keyword} ${id}: ${checker.typeToString(type, d, NO_TRUNCATION)}`;
				})
				.join("\n");
		const node = checker.typeToTypeNode(type, d, NODE_FLAGS);
		return `declare ${keyword} ${id}: ${node === undefined ? checker.typeToString(type, d, NO_TRUNCATION) : print(node)}`;
	}
	if (ts.isClassDeclaration(d)) return classSignature(checker, d);
	if (ts.isInterfaceDeclaration(d))
		return print(ts.factory.updateInterfaceDeclaration(d, withoutExport(d.modifiers), d.name, d.typeParameters, d.heritageClauses, d.members));
	if (ts.isTypeAliasDeclaration(d)) return print(ts.factory.updateTypeAliasDeclaration(d, withoutExport(d.modifiers), d.name, d.typeParameters, d.type));
	if (ts.isEnumDeclaration(d)) return print(ts.factory.updateEnumDeclaration(d, withoutExport(d.modifiers), d.name, d.members));
	if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) {
		if (d.type !== undefined || ts.isMethodSignature(d)) return print(d);
		const node = checker.typeToTypeNode(checker.getTypeAtLocation(d), d, NODE_FLAGS);
		return `${name}: ${node === undefined ? checker.typeToString(checker.getTypeAtLocation(d), d, NO_TRUNCATION) : print(node)}`;
	}
	if (ts.isSourceFile(d) || ts.isModuleDeclaration(d)) return undefined;
	return print(d);
};

/**
 * Where a workspace file is imported from: per file under `packages/<dir>/src`, the specifier of the entry whose
 * report lists it (the root entry first, then public before internal), from `api/*.api.md`.
 */
const specifiers = (): Map<string, string> => {
	const dirOf = new Map(
		workspacePackages().map((dir) => [String((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name), posix(relative(root, dir))] as const),
	);
	const found = new Map<string, { specifier: string; rank: number }>();
	for (const f of readdirSync(join(root, "api")).filter((f) => f.endsWith(".api.md"))) {
		const text = readFileSync(join(root, "api", f), "utf8");
		const pkg = /^# API report: `([^`]+)`/m.exec(text)?.[1];
		const dir = pkg === undefined ? undefined : dirOf.get(pkg);
		if (pkg === undefined || dir === undefined) continue;
		for (const part of text.split(/^(?=## )/m)) {
			const subpath = /^## `(\.[^`]*)`/.exec(part)?.[1];
			if (subpath === undefined) continue;
			const rank = (subpath === "." ? 0 : 1) + (part.includes("internal (not public API") ? 2 : 0);
			const specifier = subpath === "." ? pkg : `${pkg}/${subpath.slice(2)}`;
			for (const row of part.matchAll(/^\| `[^`]+` \| [^|]+ \| `([^`]+)` \|/gm)) {
				const file = posix(join(dir, row[1]!)).replace(/\.ts$/, "");
				// A file re-exported from another package's entry is that package's own (`../causalog/src/…`).
				if (!file.startsWith(`${dir}/`)) continue;
				const best = found.get(file);
				if (best === undefined || rank < best.rank) found.set(file, { specifier, rank });
			}
		}
	}
	return new Map([...found].map(([file, { specifier }]) => [file, specifier]));
};

let specifierOfFile: Map<string, string> | undefined;

/**
 * A signature with every `import("<absolute path>")` the checker writes replaced by what a reader imports: a
 * workspace file by its package's entry (else the package's name), a dependency by its package's name.
 */
const withSpecifiers = (text: string): string =>
	text.replace(/import\("([^"]+)"\)/g, (whole, path: string) => {
		if (!path.startsWith("/")) return whole;
		const modules = path.lastIndexOf("/node_modules/");
		if (modules >= 0) {
			const name = /^(@[^/]+\/[^/]+|[^/]+)/.exec(path.slice(modules + "/node_modules/".length))?.[1];
			return name === undefined ? whole : `import("${name.startsWith("@types/") ? name.slice(7) : name}")`;
		}
		const rel = posix(relative(root, path)).replace(/\.d\.ts$|\.ts$/, "");
		specifierOfFile ??= specifiers();
		const own = specifierOfFile.get(rel);
		if (own !== undefined) return `import("${own}")`;
		const dir = /^packages\/[^/]+/.exec(rel)?.[0];
		const name = dir === undefined ? undefined : (JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { name?: string }).name;
		return `import("${name ?? rel}")`;
	});

/** The signatures of a member: one per declaration; a function's implementation is left out when it has overloads. */
const signaturesOf = (checker: ts.TypeChecker, m: Found): string[] => {
	const overloaded = m.declarations.some((d) => ts.isFunctionDeclaration(d) && d.body === undefined);
	const out: string[] = [];
	for (const d of m.declarations) {
		if (overloaded && ts.isFunctionDeclaration(d) && d.body !== undefined) continue;
		const short = m.name.split(".").at(-1)!;
		const raw = signatureOf(checker, d, short);
		const text = raw === undefined ? undefined : withSpecifiers(raw);
		if (text !== undefined && !out.includes(text)) out.push(text);
	}
	return out;
};

/** A declaration's own `/** … *\/` comment, its text without the stars; a namespace's is its module's header. */
const commentOf = (d: ts.Declaration): string | undefined => {
	const sf = d.getSourceFile();
	let node: ts.Node = ts.isVariableDeclaration(d) && ts.isVariableStatement(d.parent.parent) ? d.parent.parent : d;
	if (ts.isSourceFile(node)) {
		const first = node.statements[0];
		if (first === undefined) return undefined;
		const range = (ts.getLeadingCommentRanges(sf.text, first.getFullStart()) ?? []).find((r) => sf.text.startsWith("/**", r.pos));
		return range === undefined ? undefined : unstar(sf.text.slice(range.pos, range.end));
	}
	const ranges = (ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? []).filter((r) => sf.text.startsWith("/**", r.pos));
	const last = ranges.at(-1);
	if (last === undefined) return undefined;
	const between = sf.text.slice(last.end, node.getStart(sf)).split("\n");
	if (between.slice(1, -1).some((line) => !/^\s*\/\//.test(line))) return undefined;
	return unstar(sf.text.slice(last.pos, last.end));
};

const unstar = (comment: string): string => {
	const lines = comment
		.replace(/^\/\*\*/, "")
		.replace(/\*\/$/, "")
		.split("\n")
		.map((line) => line.replace(/^\s*\* ?/, ""));
	while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
	while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
	// A one-line comment (`/** Text. */`) keeps no leading space.
	return lines.map((line, i) => (i === 0 ? line.trimStart() : line)).join("\n").trimEnd();
};

/**
 * `text` with `f` applied to each paragraph of prose (its lines joined, so a code span may cross a line), and
 * fenced and indented code blocks left as they are.
 */
const outsideFences = (text: string, f: (paragraph: string) => string): string => {
	const out: string[] = [];
	let prose: string[] = [];
	const flush = () => {
		if (prose.length > 0) out.push(f(prose.join("\n")));
		prose = [];
	};
	let fence: string | undefined;
	// An indented code block: four spaces (or a tab) in, after a blank line or another of its lines.
	let indented = false;
	let blank = true;
	for (const line of text.split("\n")) {
		const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence !== undefined) {
			if (m !== null && m[1]![0] === fence[0] && m[1]!.length >= fence.length && m[2]!.trim() === "") fence = undefined;
			out.push(line);
			continue;
		}
		const empty = line.trim() === "";
		if (!empty && /^( {4}|\t)/.test(line) && (blank || indented)) indented = true;
		else if (!empty) indented = false;
		blank = empty;
		if (indented || empty) {
			flush();
			out.push(line);
		} else if (m !== null) {
			flush();
			fence = m[1]!;
			out.push(line);
		} else prose.push(line);
	}
	flush();
	return out.join("\n");
};

/**
 * A paragraph of a comment as VitePress reads it: `{@link X}` written as code, and outside code spans every `<` and `>`
 * escaped, so a comment never opens an HTML element (Vue's compiler fails on one left open), and a line that
 * starts with `#` escaped, so a comment never adds a heading to the page.
 */
const markdownLine = (paragraph: string): string => {
	const linked = paragraph.replace(/\{@(?:link|linkcode|linkplain)\s+([^}|\s]+)(?:\s*\|\s*([^}]*)|\s+([^}]*))?\}/g, (_, target: string, a?: string, b?: string) => {
		const text = (a ?? b)?.trim();
		return text ? `${text} (\`${target}\`)` : `\`${target}\``;
	});
	const escaped = linked
		.split(/(`+[^`]*`+)/)
		.map((part, i) => (i % 2 === 1 ? part : part.replace(/&(?![a-z]+;|#\d+;)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")))
		.join("");
	return escaped.replace(/^(\s{0,3})#/gm, "$1\\#");
};

/** The tags of a comment: `@since`, the stability word, `@param`, `@returns`, … ; and its text before them. */
const splitTags = (comment: string): { body: string; tags: Array<{ tag: string; text: string }> } => {
	const body: string[] = [];
	const tags: Array<{ tag: string; text: string }> = [];
	let fence: string | undefined;
	for (const line of comment.split("\n")) {
		const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence !== undefined) {
			if (m !== null && m[1]![0] === fence[0] && m[1]!.length >= fence.length && m[2]!.trim() === "") fence = undefined;
		} else if (m !== null) fence = m[1]!;
		else {
			const tag = /^@(\w+)\s*(.*)$/.exec(line);
			if (tag !== null) {
				tags.push({ tag: tag[1]!, text: tag[2]! });
				continue;
			}
		}
		if (tags.length > 0) tags.at(-1)!.text += `\n${line}`;
		else body.push(line);
	}
	return { body: body.join("\n").trim(), tags: tags.map((t) => ({ tag: t.tag, text: t.text.trim() })) };
};

const STABILITY: Record<string, string> = {
	public: "public: settled; it changes only in a major release",
	experimental: "experimental: it may change in any release",
	internal: "internal: not public API",
	beta: "beta",
	alpha: "alpha",
};

/** A comment as Markdown: its text, then its parameters, what it returns, and a line of its other tags. */
const commentMarkdown = (comment: string): string => {
	const { body, tags } = splitTags(comment);
	const out: string[] = [];
	if (body !== "") out.push(body);
	const params = tags.filter((t) => t.tag === "param" || t.tag === "typeParam" || t.tag === "template");
	if (params.length > 0)
		out.push(
			params
				.map((t) => {
					const m = /^(\{[^}]*\}\s*)?\[?([\w$.]+)\]?\s*(?:-\s*)?([\s\S]*)$/.exec(t.text);
					return m === null ? `- ${t.text}` : `- \`${m[2]}\`${m[3] ? `: ${m[3].replace(/\n/g, " ")}` : ""}`;
				})
				.join("\n"),
		);
	for (const t of tags) {
		if (t.tag === "returns" || t.tag === "return") out.push(`**Returns** ${t.text}`);
		else if (t.tag === "throws") out.push(`**Throws** ${t.text}`);
		else if (t.tag === "deprecated") out.push(`**Deprecated** ${t.text}`);
		else if (t.tag === "see") out.push(`**See** ${t.text}`);
		else if (t.tag === "example")
			// TSDoc's `@example`: a title on its line, then a fenced block, or the code itself with no fence.
			out.push(/```|~~~/.test(t.text) ? `**Example**${/^(```|~~~)/.test(t.text) ? "\n\n" : " "}${t.text}` : `**Example**\n\n\`\`\`ts\n${t.text}\n\`\`\``);
		else if (t.tag === "remarks") out.push(t.text);
	}
	const facts = [
		...tags.filter((t) => t.tag === "since").map((t) => `Since ${t.text}`),
		...tags.filter((t) => STABILITY[t.tag] !== undefined).map((t) => `Stability: ${STABILITY[t.tag]}`),
	];
	if (facts.length > 0) out.push(facts.join(" · "));
	return outsideFences(out.join("\n\n"), markdownLine);
};

/** A member's section: its heading, what it is and where, its signatures, then its comment. */
const memberSection = (checker: ts.TypeChecker, m: Found, specifier: string): string => {
	const parts = [`## \`${m.name}\``];
	parts.push(`${m.callable ? `${m.kind}, callable` : m.kind} · [\`${m.file}:${m.line}\`](${repoBlob}/${m.file}#L${m.line})`);
	let signatures: string[];
	try {
		signatures = signaturesOf(checker, m);
	} catch (error) {
		throw new Error(`docs-site: the signature of ${m.package} ${m.entry} ${m.name}: ${String(error)}`);
	}
	// A namespace export has no declaration to show: its import does (its members follow it).
	if (signatures.length === 0 && m.topLevel && /namespace/.test(m.kind))
		signatures = [`import { ${m.name} } from "${specifier}"`];
	if (signatures.length > 0) parts.push(`\`\`\`ts\n${signatures.join("\n\n")}\n\`\`\``);
	const comment = m.declarations.map(commentOf).find((c) => c !== undefined && c.trim() !== "");
	if (comment !== undefined) parts.push(`::: v-pre\n${commentMarkdown(comment)}\n:::`);
	return parts.join("\n\n");
};

/** An entry's page: its title, where it was generated from, what it holds, then a section per member. */
const entryPage = (
	loaded: { name: string; dir: string; checker: ts.TypeChecker },
	entry: { subpath: string; source: string },
	members: ReadonlyArray<Found>,
	internal: boolean,
): { title: string; text: string } => {
	const specifier = entry.subpath === "." ? loaded.name : `${loaded.name}/${entry.subpath.slice(2)}`;
	const source = posix(relative(root, entry.source));
	const callable = members.filter((m) => m.callable).length;
	const lines = [
		`---\ntitle: ${JSON.stringify(specifier)}\neditLink: false\n---\n`,
		`# \`${specifier}\`\n`,
		`> Generated from [\`${source}\`](${repoBlob}/${source}) and the comments of its members by \`pnpm docs:build\`.\n`,
		`${internal ? "**Internal**: listed, not public API. " : ""}${members.length} members, ${callable} of them callable, in the order \`node scripts/api-members.ts\` lists them: each export, then each member of a namespace export${loaded.name === "causalog" && entry.subpath === "." ? ", then the kit (`kit.…`, what `Model.kit(registry)` returns)" : ""}. Import them from \`${specifier}\`.\n`,
	];
	if (loaded.name === "causalog" && entry.subpath === ".")
		lines.push("Every error a store or a command can fail with, with its tag and kind, is in [the error catalogue](./errors).\n");
	for (const m of members) lines.push(`${memberSection(loaded.checker, m, specifier)}\n`);
	return { title: specifier, text: lines.join("\n") };
};

const reference = () => {
	rmSync(referenceDir, { recursive: true, force: true });
	mkdirSync(referenceDir, { recursive: true });
	const pages: Page[] = [];
	const write = (file: string, title: string, sourceRel: string, section: string, text: string) => {
		writeFileSync(join(referenceDir, file), text);
		pages.push({ file, title, source: sourceRel, section });
	};
	const copy = (sourceRel: string, file: string, section: string) => {
		const text = readFileSync(join(root, sourceRel), "utf8");
		const title = firstHeading(text, file);
		const body = rewriteLinks(text, sourceRel);
		const header = `---\ntitle: ${JSON.stringify(title)}\neditLink: false\n---\n\n`;
		const note = `> Generated from [\`${sourceRel}\`](${repoBlob}/${sourceRel}) by \`pnpm docs:build\`.\n\n`;
		// The note goes after the first heading so the page still opens with its title.
		write(file, title, sourceRel, section, header + body.replace(/^(#\s+.+\n)/m, `$1\n${note}`));
	};

	// One page per entry section of the API reports, written from the member list and the comments.
	const entries = reportEntries();
	const written = new Map<string, { title: string; source: string; text: string }>();
	for (const dir of workspacePackages()) {
		const loaded = loadPackage(dir);
		if (loaded === undefined) continue;
		const found = membersOf(loaded);
		for (const entry of loaded.entries) {
			const reported = entries.find((e) => e.pkg === loaded.name && e.subpath === entry.subpath);
			if (reported === undefined) continue;
			const seen = new Set<string>();
			const members = found.filter((m) => m.entry === entry.subpath && !seen.has(m.name) && (seen.add(m.name), true));
			const page = entryPage(loaded, entry, members, reported.internal);
			written.set(reported.file, { title: page.title, source: posix(relative(root, entry.source)), text: page.text });
		}
	}
	for (const e of entries) {
		const page = written.get(e.file);
		if (page === undefined) throw new Error(`docs-site: no members for ${e.pkg} ${e.subpath}: is it in pnpm-workspace.yaml?`);
		write(e.file, page.title, page.source, "Packages", page.text);
	}
	if (existsSync(join(root, "api", "errors.md"))) copy("api/errors.md", "errors.md", "Errors");
	const specDir = join(root, "docs", "spec");
	if (existsSync(specDir))
		for (const f of readdirSync(specDir).filter((f) => f.endsWith(".md")).sort())
			copy(`docs/spec/${f}`, `spec-${f}`, "Specifications");

	const sections = [...new Set(pages.map((p) => p.section))];
	const index = [
		"---\ntitle: Reference\n---\n",
		"# Reference\n",
		"Generated from the repository on every build: a page per entry point, with a section per member (its signature, its comment and its examples) from the packages' source, the error catalogue (`pnpm error-catalogue`) and the specifications in `docs/spec/`. A page here is never edited by hand; change its source.\n",
		...sections.flatMap((s) => [
			`## ${s}\n`,
			pages
				.filter((p) => p.section === s)
				.map((p) => `- [${p.title}](./${p.file.replace(/\.md$/, "")}) (\`${p.source}\`)`)
				.join("\n") + "\n",
		]),
	].join("\n");
	writeFileSync(join(referenceDir, "index.md"), index);
	// The sidebar reads this, so the config never lists generated pages by hand.
	writeFileSync(
		join(referenceDir, "sidebar.json"),
		JSON.stringify(
			sections.map((s) => ({
				text: s,
				items: pages.filter((p) => p.section === s).map((p) => ({ text: p.title, link: `/reference/${p.file.replace(/\.md$/, "")}` })),
			})),
			null,
			"\t",
		) + "\n",
	);
	console.log(`docs-site: ${pages.length} reference pages in ${posix(relative(root, referenceDir))}/`);
};

/** Every Markdown page of the site that a person writes (not generated, not VitePress's own folder). */
const authoredPages = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const full = join(dir, name);
		if (name.startsWith(".") || name === "node_modules" || full === referenceDir) return [];
		if (statSync(full).isDirectory()) return authoredPages(full);
		return name.endsWith(".md") ? [full] : [];
	});

type Example = { line: number; code: string };

/** The `ts example` blocks of a page, in order. Fences are tracked so a block nested in a longer fence (a
 * Markdown sample showing the syntax) is not taken for an example. */
const examplesOf = (text: string): Example[] => {
	const found: Example[] = [];
	let open: { fence: string; example: boolean; line: number; body: string[] } | undefined;
	text.split("\n").forEach((line, i) => {
		const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (open === undefined) {
			if (m === null) return;
			const info = m[2].trim().split(/\s+/);
			open = { fence: m[1], example: /^(ts|typescript)$/.test(info[0] ?? "") && info.includes("example"), line: i + 1, body: [] };
		} else if (m !== null && m[1][0] === open.fence[0] && m[1].length >= open.fence.length && m[2].trim() === "") {
			if (open.example) found.push({ line: open.line, code: open.body.join("\n") + "\n" });
			open = undefined;
		} else open.body.push(line);
	});
	return found;
};

/**
 * Whether a fence's info string opens TypeScript: `ts`, `typescript` or `tsx`, alone or with VitePress's
 * options (`ts{1,3}`, `ts:line-numbers`, `ts [file.ts]`).
 */
const isTypeScript = (info: ReadonlyArray<string>): boolean => /^(ts|typescript|tsx)([{:]|$)/.test(info[0] ?? "");

/**
 * The TypeScript blocks of a page that are not examples, by line: nothing checks them. Only a block whose info
 * string is exactly `ts example` (or `typescript example`) is extracted, so `ts{1,3} example` is reported too.
 */
const uncheckedOf = (text: string): number[] => {
	const found: number[] = [];
	let open: { fence: string; unchecked: boolean; line: number } | undefined;
	text.split("\n").forEach((line, i) => {
		const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (open === undefined) {
			if (m === null) return;
			const info = m[2].trim().split(/\s+/);
			const example = /^(ts|typescript)$/.test(info[0] ?? "") && info.includes("example");
			open = { fence: m[1], unchecked: isTypeScript(info) && !example, line: i + 1 };
		} else if (m !== null && m[1][0] === open.fence[0] && m[1].length >= open.fence.length && m[2].trim() === "") {
			if (open.unchecked) found.push(open.line);
			open = undefined;
		}
	});
	return found;
};

/** Writes `text`'s examples to `out` as `<stem>.<n>.ts`, each headed by where it came from; returns how many. */
const extract = (text: string, sourceRel: string, out: string, stem: string): number => {
	const found = examplesOf(text);
	found.forEach(({ line, code }, i) => {
		const header = `// Extracted from ${sourceRel}:${line} by \`pnpm docs:examples\`. Edit that file, not this one.\n`;
		writeFileSync(join(out, `${stem}.${i + 1}.ts`), header + code);
	});
	return found.length;
};

const tsgo = join(root, "node_modules", ".bin", "tsgo");

/** `tsgo -p <project>` in `cwd`; whether it passed. */
const typeCheck = (cwd: string, project: string): boolean => spawnSync(tsgo, ["-p", project], { cwd, stdio: "inherit" }).status === 0;

/** The compiler options of a package's docs examples: the core's strictness, for a Node application. */
const packageExamplesConfig = {
	compilerOptions: {
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		module: "NodeNext",
		moduleResolution: "NodeNext",
		moduleDetection: "force",
		target: "ES2022",
		lib: ["ES2022", "DOM", "DOM.Iterable"],
		types: ["node"],
		isolatedModules: true,
		exactOptionalPropertyTypes: false,
	},
	include: ["*.ts"],
};

/** The documents a package ships beside its code whose examples are checked: its README, and the core's AGENTS.md. */
const packageDocs = ["README.md", "AGENTS.md"];

/**
 * The unchecked-block matcher on a planted page, so a matcher that matches nothing cannot pass: every kind of
 * TypeScript fence is reported by its line, and an example, another language and a block nested in a longer
 * fence are not.
 */
const plantedUnchecked = [
	"```ts", "a", "```", //                          1: reported
	"```ts example", "a", "```", //                  4
	"```ts{1,3}", "a", "```", //                     7: reported
	"```ts:line-numbers", "a", "```", //            10: reported
	"```tsx", "a", "```", //                        13: reported
	"~~~typescript", "a", "~~~", //                 16: reported
	"````md", "```ts", "a", "```", "````", //       19
	"```text", "a", "```", //                       24
	"```ts [file.ts]", "a", "```", //               27: reported
].join("\n");
const plantedReported = [1, 7, 10, 13, 16, 27];

const examples = (only?: string) => {
	const reported = uncheckedOf(plantedUnchecked);
	if (JSON.stringify(reported) !== JSON.stringify(plantedReported)) {
		console.error(`docs-site: the unchecked-block matcher reported lines ${JSON.stringify(reported)} of the planted page, not ${JSON.stringify(plantedReported)}`);
		process.exit(1);
	}
	// One package's comments (a fixture): the pages and the READMEs are not read.
	if (only !== undefined) {
		if (!commentExamples(only)) process.exit(1);
		console.log("docs-site: examples type-check");
		return;
	}
	rmSync(examplesOut, { recursive: true, force: true });
	mkdirSync(examplesOut, { recursive: true });
	let count = 0;
	const unchecked: string[] = [];
	for (const page of authoredPages(site).sort()) {
		const rel = posix(relative(site, page));
		const stem = rel.replace(/\.md$/, "").replace(/[^A-Za-z0-9]+/g, "-");
		const text = readFileSync(page, "utf8");
		count += extract(text, `docs-site/${rel}`, examplesOut, stem);
		unchecked.push(...uncheckedOf(text).map((line) => `docs-site/${rel}:${line}`));
	}
	console.log(`docs-site: ${count} example(s) extracted to ${posix(relative(root, examplesOut))}/`);
	let failed = !typeCheck(pkgDir, "examples.tsconfig.json");
	if (failed) console.error("docs-site: an example does not type-check (paths above are under packages/causalog/)");

	const packagesDir = join(root, "packages");
	for (const dir of readdirSync(packagesDir).sort()) {
		const docs = packageDocs.map((file) => join(packagesDir, dir, file)).filter(existsSync);
		if (docs.length === 0) continue;
		const out = join(packagesDir, dir, "build", "docs-examples");
		rmSync(out, { recursive: true, force: true });
		mkdirSync(out, { recursive: true });
		let found = 0;
		for (const doc of docs) {
			const rel = posix(relative(root, doc));
			const text = readFileSync(doc, "utf8");
			found += extract(text, rel, out, posix(relative(join(packagesDir, dir), doc)).replace(/\.md$/, "").replace(/[^A-Za-z0-9]+/g, "-"));
		}
		if (found === 0) {
			rmSync(out, { recursive: true, force: true });
			continue;
		}
		writeFileSync(join(out, "tsconfig.json"), JSON.stringify(packageExamplesConfig, null, "\t") + "\n");
		console.log(`docs-site: ${found} example(s) of packages/${dir} extracted to ${posix(relative(root, out))}/`);
		if (!typeCheck(out, "tsconfig.json")) {
			console.error(`docs-site: an example of packages/${dir} does not type-check (paths above are under ${posix(relative(root, out))}/)`);
			failed = true;
		}
	}

	if (!commentExamples()) failed = true;

	if (unchecked.length > 0) {
		console.error(
			`docs-site: ${unchecked.length} \`ts\` block(s) that nothing checks; mark each \`ts example\` (a whole module), include it from examples/ with <<<, or write it as \`text\`:\n${unchecked.map((at) => `  ${at}`).join("\n")}`,
		);
		failed = true;
	}
	if (failed) process.exit(1);
	console.log("docs-site: examples type-check");
};

/**
 * The blocks in the packages' comments (api-members), checked against the source: whether every member's example
 * compiles. `root` is one package's directory (a fixture) in place of the workspace's.
 */
const commentExamples = (root?: string): boolean => {
	let failed = false;
	const listing = listMembers({ examples: true, ...(root === undefined ? {} : { root }) });
	for (const pkg of [...new Set(listing.members.map((m) => m.package))]) {
		const callable = listing.members.filter((m) => m.package === pkg && !m.internal && m.callable);
		const blocks = (listing.blocks ?? []).filter((b) => b.package === pkg);
		const failingExamples = blocks.filter((b) => b.member !== null && b.diagnostics.length > 0);
		const failingOthers = blocks.filter((b) => b.member === null && b.diagnostics.length > 0);
		console.log(
			`docs-site: ${pkg}: ${callable.filter((m) => (m.examples ?? []).length > 0).length} of ${callable.length} callable members have an example; ${blocks.length} block(s) in comments${failingOthers.length > 0 ? `, ${failingOthers.length} outside an **Example** line do not compile yet` : ""}`,
		);
		for (const b of failingExamples) {
			console.error(`docs-site: ${b.file}:${b.line}: the example of ${b.member} does not type-check:`);
			for (const d of b.diagnostics) console.error(`  ${b.file}:${d.line}: ${d.message}`);
			failed = true;
		}
	}
	return !failed;
};

const mode = process.argv[2];
if (mode === "reference") reference();
else if (mode === "examples") {
	const at = process.argv.indexOf("--root");
	examples(at >= 0 ? process.argv[at + 1] : undefined);
} else {
	console.error("usage: node scripts/docs-site.ts reference|examples [--root <dir>]");
	process.exit(2);
}
