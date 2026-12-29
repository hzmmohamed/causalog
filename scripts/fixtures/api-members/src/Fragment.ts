/**
 * A comment's block that is a fragment, not a module: it names what it never declares nor imports, so it never
 * compiles. api-members reports it, checked, outside any **Example** line.
 *
 * ```ts
 * const total = undeclared.length + yetAnother
 * ```
 */
export const fragment = true
