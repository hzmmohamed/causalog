/**
 * Shapes and their areas. This block is the module's, under no **Example** line, so it is nobody's example:
 *
 * ```ts
 * import { Shapes } from "api-members-fixture"
 *
 * export const shapes = [Shapes.circle(1), Shapes.square(2)]
 * ```
 */

/** A shape: a circle by its radius, or a square by its side. */
export type Shape = { readonly kind: "circle"; readonly radius: number } | { readonly kind: "square"; readonly side: number }

/**
 * A circle of a radius.
 *
 * **Example** (A unit circle)
 *
 * ```ts
 * import { Shapes } from "api-members-fixture"
 *
 * export const unit: Shapes.Shape = Shapes.circle(1)
 * ```
 */
export function circle(radius: number): Shape {
	return { kind: "circle", radius }
}

/**
 * A square of a side.
 *
 * **Example** (A name that does not exist)
 *
 * ```ts
 * import { Shapes } from "api-members-fixture"
 *
 * export const square = Shapes.nope(2)
 * ```
 */
export function square(side: number): Shape {
	return { kind: "square", side }
}

/** The area of a shape. */
export function area(shape: Shape): number {
	return shape.kind === "circle" ? Math.PI * shape.radius ** 2 : shape.side ** 2
}
