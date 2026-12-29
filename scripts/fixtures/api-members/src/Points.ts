/**
 * Points on a plane. The module's header holds an example, above a declaration with no comment of its own: it is
 * the module's, never that declaration's.
 *
 * **Example** (The origin)
 *
 * ```ts
 * import { Points } from "api-members-fixture"
 *
 * export const origin = Points.origin
 * ```
 */

export const origin = { x: 0, y: 0 }

/**
 * The distance between two points. A line comment sits between this comment and the function: it is still the
 * function's own.
 *
 * **Example** (From the origin)
 *
 * ```ts
 * import { Points } from "api-members-fixture"
 *
 * export const five = Points.distance(Points.origin, { x: 3, y: 4 })
 * ```
 */
// eslint-disable-next-line no-restricted-syntax
export function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
	return Math.hypot(a.x - b.x, a.y - b.y)
}
