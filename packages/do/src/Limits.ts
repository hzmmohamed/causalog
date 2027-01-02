/**
 * The limits of a Cloudflare Durable Object that causalog's code has to fit: one table of constants, each with the
 * page it comes from. A statement, a value or a message over one of them is refused by the platform, and by the
 * Node shim of `@causalog/do/testing`, which enforces the SQL ones.
 *
 * Read on 2027-01-01 on Cloudflare's "Limits" page of Durable Objects
 * (https://developers.cloudflare.com/durable-objects/platform/limits/) and its WebSocket pages, and checked in
 * `workerd` the same day: it refused a statement of 100,001 bytes, 101 bound parameters, 101 joined `OR`s and a
 * value of 8,390,000 bytes, and took the values just below.
 *
 * @since 0.1.0
 * @experimental
 */

/**
 * The limits, in bytes or counts.
 *
 * **Example** (Chunk the ids of a lookup to fit one statement)
 *
 * ```ts
 * import { Limits } from "@causalog/do"
 *
 * export const chunks = (ids: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
 *   const out: Array<ReadonlyArray<string>> = []
 *   for (let i = 0; i < ids.length; i += Limits.boundParameters) out.push(ids.slice(i, i + Limits.boundParameters))
 *   return out
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const Limits = {
	/** The most parameters one statement binds: 100 (Durable Objects, "Limits": "Maximum bound parameters per query"). */
	boundParameters: 100,
	/** The longest statement, in UTF-8 bytes, not characters: 100,000 (Durable Objects, "Limits": "Maximum SQL statement length", 100 KB). */
	statementBytes: 100_000,
	/**
	 * The largest string, blob or row, in bytes: 8 MB (Durable Objects, "Limits": "Maximum string, BLOB or table row size"),
	 * 8,388,608 bytes as `workerd` counts them (it refused 8,390,000 and took 8,000,000). Two values of 5 MB in one row
	 * are over it.
	 */
	rowBytes: 8 * 1024 * 1024,
	/** The deepest expression: 100 levels, so a chain of 101 joined `OR`s is refused (measured in `workerd`). */
	expressionDepth: 100,
	/** The longest `LIKE` or `GLOB` pattern, in bytes: 50 (Durable Objects, "Limits"). */
	likePatternBytes: 50,
	/** The most one object stores, in bytes: 10 GB (Durable Objects, "Limits": "Storage per Durable Object"). */
	objectBytes: 10 * 1000 * 1000 * 1000,
	/** The largest attachment of a hibernatable WebSocket, in bytes: 16,384 (`serializeAttachment`). */
	socketAttachmentBytes: 16_384,
	/** The largest message a Durable Object's WebSocket receives, in bytes: 32 MiB (Durable Objects, "Limits"). */
	receivedMessageBytes: 32 * 1024 * 1024,
} as const
