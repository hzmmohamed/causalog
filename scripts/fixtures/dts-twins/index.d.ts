/**
 * The shipments of the company. A user's library uses them as this example does; `./library.js` is the user's
 * module, not one of this package's.
 *
 * @example
 * ```ts
 * import { library } from "./library.js"
 * const shipments = await import("./library.js")
 * ```
 */
export declare const Shipping: typeof import("./shipment.js").shipment;
export * as Shipment from "./shipment.js";
export { shipment } from "./shipment.js";
// A line comment names "./library.js" too: `export * from "./library.js"`.
export declare const note: "from './library.js'";
