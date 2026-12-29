#!/usr/bin/env node
/**
 * docs-site: the generated half of the documentation site (`docs-site/`, DOC01; design in
 * `docs/architecture/release.md` §5).
 *
 *   node scripts/docs-site.ts reference   write `docs-site/reference/` from `api/*.api.md`, `api/errors.md`
 *                                         and `docs/spec/*.md` (run by `pnpm docs:build`)
 *   node scripts/docs-site.ts examples    extract every code block marked as an example and type-check it
 *   node scripts/docs-site.ts examples --root <dir>
 *                                         the same check, on the comments of the package in <dir> only (a fixture)
 *
 * Reference: one page per entry point of each API report (a package with one entry gets one page; the
 * root entry's page carries the report's error catalogue; AE10), the error catalogue and each spec,
 * copied with a frontmatter title. Links that point outside the copied file (to the repository) are
 * rewritten to GitHub, so the site's dead-link check stays strict for its own pages. The folder is
 * generated, so it is git-ignored; the reports themselves stay the source (`pnpm api-report:check`).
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

import { listMembers } from "./api-members.ts";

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

/**
 * An API report cut into one page per entry point: the report's title and summary, then the entry's
 * section; the root entry's page (or the only entry's) also carries the error catalogue. A report with
 * one entry is one page, as written.
 */
const entryPages = (report: string): Array<{ suffix: string; text: string }> => {
	const parts = report.split(/^(?=## )/m);
	const head = parts[0]!;
	const entries = parts.filter((p) => /^## `\.[^`]*`/.test(p));
	const rest = parts.slice(1).filter((p) => !entries.includes(p)).join("");
	if (entries.length <= 1) return [{ suffix: "", text: report }];
	const pkg = /^# API report: `([^`]+)`/m.exec(head)?.[1] ?? "";
	return entries.map((section) => {
		const subpath = /^## `(\.[^`]*)`/.exec(section)![1]!;
		const specifier = subpath === "." ? pkg : `${pkg}/${subpath.slice(2)}`;
		const title = head.replace(/^# API report: `[^`]+`/m, `# API report: \`${specifier}\``);
		return {
			suffix: subpath === "." ? "" : `-${subpath.slice(2).replace(/\//g, "-")}`,
			text: title + section + (subpath === "." ? rest : ""),
		};
	});
};

const reference = () => {
	rmSync(referenceDir, { recursive: true, force: true });
	mkdirSync(referenceDir, { recursive: true });
	const pages: Page[] = [];
	const copy = (sourceRel: string, file: string, section: string, content?: string) => {
		const text = content ?? readFileSync(join(root, sourceRel), "utf8");
		const title = firstHeading(text, file);
		const body = rewriteLinks(text, sourceRel);
		const header = `---\ntitle: ${JSON.stringify(title)}\neditLink: false\n---\n\n`;
		const note = `> Generated from [\`${sourceRel}\`](${repoBlob}/${sourceRel}) by \`pnpm docs:build\`.\n\n`;
		// The note goes after the first heading so the page still opens with its title.
		const withNote = body.replace(/^(#\s+.+\n)/m, `$1\n${note}`);
		writeFileSync(join(referenceDir, file), header + withNote);
		pages.push({ file, title, source: sourceRel, section });
	};

	const reports = readdirSync(join(root, "api"))
		.filter((f) => f.endsWith(".api.md"))
		.sort();
	if (reports.length === 0) throw new Error("no api/*.api.md: run `pnpm api-report` first");
	for (const f of reports) {
		const sourceRel = `api/${f}`;
		const base = f.replace(/\.api\.md$/, "");
		for (const entry of entryPages(readFileSync(join(root, sourceRel), "utf8")))
			copy(sourceRel, `${base}${entry.suffix}.md`, "Packages", entry.text);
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
		"Generated from the repository on every build: the API reports (`pnpm api-report`), the error catalogue (`pnpm error-catalogue`) and the specifications in `docs/spec/`. A page here is never edited by hand; change its source.\n",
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
				items: pages
					.filter((p) => p.section === s)
					.map((p) => ({ text: p.title.replace(/^API report: /, ""), link: `/reference/${p.file.replace(/\.md$/, "")}` })),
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
