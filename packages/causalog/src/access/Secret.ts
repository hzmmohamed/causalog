/**
 * The `Secret` guard (I10, `docs/architecture/authentication.md` §3.2): a
 * secret never reaches an event or a deployed query.
 *
 * An event is content-addressed, copied to every replica whose selection
 * covers it, and kept, so a payload is public within its cone and permanent.
 * {@link Secret} brands a value that must not be one; `Registry.define`
 * refuses a payload that holds it, or an Effect `Redacted`, at any depth, and
 * `Deployment.manifest` refuses a query whose parameters hold either. What an
 * event may hold instead is a keyed digest (`Access.Digest`).
 *
 * The schemas carry a marker annotation ({@link MARKER}), because a brand
 * leaves no trace in a schema's AST: it is how the guard tells a `Secret`
 * from a `string`, and the domain lint a `Digest` from one.
 *
 * @module
 */
import { Schema as S } from "effect"
import type { SchemaAST } from "effect"

/** The annotation key that marks {@link Secret} and `Access.Digest`. */
export const MARKER = "causalog/access"

/**
 * A live secret: a password, a one-time code, a link token, a key. Use it in
 * command inputs and replies; an event payload or a query's parameters that
 * hold it are refused (`Registry.define`, `Deployment.manifest`). The event
 * holds its digest (`Access.Digest`).
 */
export const Secret = S.String.pipe(S.brand("causalog/Secret")).annotate({ [MARKER]: "Secret" })
/** {@link Secret}'s type. */
export type Secret = typeof Secret.Type

/** What a schema holds that no event or deployed query may: a {@link Secret} or an Effect `Redacted`. */
export interface SecretAt {
	/** The field's path in the schema: its members' names, joined by `.`; `""` for the schema itself. */
	readonly path: string
	readonly kind: "Secret" | "Redacted"
}

/** The id of `Schema.Redacted`'s declaration (Effect's schema representation). */
const REDACTED_ID = "effect/schema/Redacted"

const kindOf = (ast: SchemaAST.AST): SecretAt["kind"] | undefined => {
	const annotations = ast.annotations as
		| { readonly [MARKER]?: unknown; readonly representation?: { readonly id?: unknown } }
		| undefined
	if (annotations?.[MARKER] === "Secret") return "Secret"
	if (ast._tag === "Declaration" && annotations?.representation?.id === REDACTED_ID) return "Redacted"
	return undefined
}

/** Whether `ast` is marked `kind` (`"Digest"` is `Access.Digest`, with any further annotation or check). */
export const isMarked = (ast: SchemaAST.AST, kind: "Secret" | "Digest"): boolean =>
	(ast.annotations as { readonly [MARKER]?: unknown } | undefined)?.[MARKER] === kind

const join = (path: string, name: PropertyKey): string => (path === "" ? String(name) : `${path}.${String(name)}`)

/**
 * Visits `ast` and every schema inside it, depth first, with its path: a
 * struct member adds its name to the path; an array element, a union member,
 * a record value, an optional wrapper and a declaration's type parameter (an
 * `Option`, a class) keep their parent's. The encoded side of a
 * transformation is visited as well as its type side. `enter` returning
 * `false` skips what is inside a node; a recursive schema (a `suspend`) is
 * visited once round its cycle. A node is visited once per path: a class
 * reaches its fields' struct both as its type parameter and as its encoded
 * side, and its fields are reported once.
 */
const walk = (ast: SchemaAST.AST, enter: (ast: SchemaAST.AST, path: string, member: boolean) => boolean): void => {
	// The nodes above the one visited.
	const above = new Set<SchemaAST.AST>()
	// The paths each node has been visited at.
	const visited = new Map<SchemaAST.AST, Set<string>>()
	const visit = (node: SchemaAST.AST, path: string, member: boolean): void => {
		if (above.has(node)) return
		const paths = visited.get(node) ?? new Set<string>()
		if (paths.has(path)) return
		visited.set(node, paths.add(path))
		if (!enter(node, path, member)) return
		above.add(node)
		switch (node._tag) {
			case "Objects":
				for (const property of node.propertySignatures) visit(property.type, join(path, property.name), true)
				for (const index of node.indexSignatures) visit(index.type, path, false)
				break
			case "Arrays":
				for (const element of [...node.elements, ...node.rest]) visit(element, path, false)
				break
			case "Union":
				for (const type of node.types) visit(type, path, false)
				break
			case "Suspend":
				visit(node.thunk(), path, false)
				break
			case "Declaration":
				for (const parameter of node.typeParameters) visit(parameter, path, false)
				break
			default:
				break
		}
		for (const link of node.encoding ?? []) visit(link.to, path, false)
		above.delete(node)
	}
	visit(ast, "", false)
}

/**
 * Every place `schema` holds a {@link Secret} or a `Redacted`, at any depth,
 * in the order its fields are declared (paths as `link.key`).
 */
export const secretsOf = (schema: { readonly ast: SchemaAST.AST }): ReadonlyArray<SecretAt> => {
	const found: Array<SecretAt> = []
	walk(schema.ast, (ast, path) => {
		const kind = kindOf(ast)
		if (kind === undefined) return true
		found.push({ path, kind })
		return false
	})
	return found
}

/** One struct member of a schema, at any depth: its path (as `link.key`) and its schema. */
export interface Member {
	readonly path: string
	readonly ast: SchemaAST.AST
}

/** Every struct member of `schema`, at any depth, in the order they are declared. */
export const membersOf = (schema: { readonly ast: SchemaAST.AST }): ReadonlyArray<Member> => {
	const found: Array<Member> = []
	walk(schema.ast, (ast, path, member) => {
		if (member) found.push({ path, ast })
		return true
	})
	return found
}

/** Whether `ast` is, or holds (as an optional, nullable or array value), an `Access.Digest`. */
export const holdsDigest = (ast: SchemaAST.AST): boolean => {
	let digest = false
	walk(ast, (node, _path, member) => {
		if (member) return false
		if (isMarked(node, "Digest")) digest = true
		return !digest
	})
	return digest
}
