/**
 * Tests of the CommonJS twins of scripts/dts-values.ts and of dist-smoke's step 9 (#641), on the declarations of
 * `scripts/fixtures/dts-twins`: the code imports `./shipment.js`, and a JSDoc example imports `./library.js`, a user's
 * module the package does not hold. The twin renames the code's specifiers and keeps the comment's, step 9 passes on
 * it, and a real `.js` import in a `.d.cts` still fails step 9.
 *
 *   node --test scripts/dts-values.test.ts
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { commonJsDeclarationProblems, commonJsTwin, relativeSpecifiers } from "./dts-values.ts";

const fixtures = join(import.meta.dirname, "fixtures", "dts-twins");
const index = readFileSync(join(fixtures, "index.d.ts"), "utf8");

const scratch = mkdtempSync(join(tmpdir(), "causalog-dts-values-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A packages directory holding one package that publishes CommonJS, its `dist` the fixtures and their twins. */
const packages = (name: string, twin: (file: string, text: string) => string = (_, text) => commonJsTwin(text)): string => {
	const dir = join(scratch, name);
	const dist = join(dir, "shipping", "dist");
	cpSync(fixtures, dist, { recursive: true });
	writeFileSync(
		join(dir, "shipping", "package.json"),
		JSON.stringify({ name: "shipping", exports: { ".": { import: "./dist/index.d.ts", require: "./dist/index.d.cts" } } })
	);
	for (const file of ["index", "shipment"]) {
		const text = readFileSync(join(dist, `${file}.d.ts`), "utf8");
		writeFileSync(join(dist, `${file}.d.cts`), twin(file, text));
	}
	return dir;
};

test("only the code's specifiers are found, not those of comments or strings", () => {
	assert.deepEqual(
		relativeSpecifiers(index).map((s) => s.text),
		["./shipment.js", "./shipment.js", "./shipment.js"]
	);
	for (const s of relativeSpecifiers(index)) assert.equal(index.slice(s.start, s.end), s.text);
});

test("the twin renames the code's imports and keeps the JSDoc example's", () => {
	const twin = commonJsTwin(index);
	assert.match(twin, /typeof import\("\.\/shipment\.cjs"\)\.shipment;/);
	assert.match(twin, /export \* as Shipment from "\.\/shipment\.cjs";/);
	assert.match(twin, /export \{ shipment \} from "\.\/shipment\.cjs";/);
	assert.match(twin, / \* import \{ library \} from "\.\/library\.js"\n/);
	assert.match(twin, / \* const shipments = await import\("\.\/library\.js"\)\n/);
	assert.match(twin, /\/\/ A line comment names "\.\/library\.js" too: `export \* from "\.\/library\.js"`\./);
	assert.match(twin, /"from '\.\/library\.js'"/);
	// Nothing else changed: the comments are the `.d.ts`'s, byte for byte.
	assert.equal(twin.replaceAll("./shipment.cjs", "./shipment.js"), index);
});

test("step 9 passes on twins whose JSDoc example imports a .js file", () => {
	assert.deepEqual(commonJsDeclarationProblems(packages("example")), []);
});

test("step 9 fails on a real .js import in a .d.cts", () => {
	const dir = packages("real-js", (file, text) =>
		file === "index" ? commonJsTwin(text).replace('export * as Shipment from "./shipment.cjs"', 'export * as Shipment from "./shipment.js"') : commonJsTwin(text)
	);
	assert.deepEqual(commonJsDeclarationProblems(dir), ['shipping: dist/index.d.cts imports "./shipment.js", not a .cjs file']);
});

test("step 9 fails on a .d.cts that imports a twin that is not there", () => {
	const dir = packages("missing", (_, text) => commonJsTwin(text).replaceAll("./shipment.cjs", "./parcel.cjs"));
	assert.equal(commonJsDeclarationProblems(dir).length, 3);
});
