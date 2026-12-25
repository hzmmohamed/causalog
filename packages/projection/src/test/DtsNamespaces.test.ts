/**
 * The declaration pass of the projection packages' builds (`dts-namespaces.ts`): a namespace member that
 * rollup-plugin-dts wrote through an alias names its own declaration, and every other member is left as written.
 */
import { describe, expect, it } from "vitest"

import { nameNamespaceMembers } from "../../dts-namespaces.js"

const bundled = [
	`type DdlText = string & Brand.Brand<"DdlText">;`,
	`declare const DdlText: Brand.Constructor<DdlText>;`,
	`declare const ddl: (strings: TemplateStringsArray) => DdlText;`,
	`declare class DdlUnparsable extends DdlUnparsable_base {}`,
	`type Ddl_DdlText = DdlText;`,
	`declare const Ddl_DdlText: typeof DdlText;`,
	`declare const Ddl_ddl: typeof ddl;`,
	`declare const Ddl_DdlUnparsable: typeof DdlUnparsable;`,
	`type Ddl_DdlUnparsable = DdlUnparsable;`,
	`declare namespace Ddl {`,
	`  export { Ddl_DdlText as DdlText, Ddl_ddl as ddl, type Ddl_DdlUnparsable as DdlUnparsable };`,
	`}`,
	``,
].join("\n")

describe("nameNamespaceMembers", () => {
	it("re-exports each aliased member from its own declaration, its value and its type together", () => {
		const fixed = nameNamespaceMembers(bundled)
		expect(fixed).toContain(
			`declare namespace Ddl {\n  export { DdlText as DdlText, ddl as ddl, DdlUnparsable as DdlUnparsable };\n}`
		)
		// Only the namespace changes; the declarations stay.
		expect(fixed.replace(/declare namespace Ddl \{\n[^\n]*\n\}/, "")).toBe(
			bundled.replace(/declare namespace Ddl \{\n[^\n]*\n\}/, "")
		)
	})

	it("keeps a generic alias's member, naming the declaration without its parameters", () => {
		const text = [
			`type Rows<T> = { readonly rows: T };`,
			`type Q_Rows<T> = Rows<T>;`,
			`declare namespace Q {`,
			`  export { type Q_Rows as Rows };`,
			`}`,
		].join("\n")
		expect(nameNamespaceMembers(text)).toContain(`  export { Rows as Rows };`)
	})

	it("leaves a member alone when its alias is not a plain alias of one declaration", () => {
		const text = [
			`declare const A: number;`,
			`declare const B: number;`,
			// The same alias for two declarations: ambiguous.
			`declare const N_x: typeof A;`,
			`type N_x = B;`,
			// An alias of an expression, not of a name.
			`type N_y = A | B;`,
			`declare namespace N {`,
			`  export { N_x as x, type N_y as y, z as z };`,
			`}`,
		].join("\n")
		expect(nameNamespaceMembers(text)).toBe(text)
	})

	it("leaves a file with no namespace unchanged", () => {
		const text = `declare const a: number;\nexport { a };\n`
		expect(nameNamespaceMembers(text)).toBe(text)
	})
})
