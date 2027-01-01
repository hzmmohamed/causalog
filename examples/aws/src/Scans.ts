/**
 * The drain's one projector: each scan as a row of `shipping_read.scans`, INTERACTIVE, so a courier's screen reads a
 * scan within a second of its append. The deploy step sets its tables up (`src/schema.ts`, by hand until L07); the
 * drain only steps it.
 */
import { Effect } from "effect"
import { Ddl } from "@causalog/projection"
import { Freshness } from "@causalog/projection"
import { Builder, SqlIntent } from "@causalog/projection-postgres"
import { shipping } from "./Shipping.ts"

export const Scans = Builder.Projector.for(shipping)
	.withId("shipping_scans")
	.withName("shipping_scans")
	.withSchema("shipping_read")
	.freshness(Freshness.Freshness.INTERACTIVE)
	.table("scans", Ddl.ddl`CREATE TABLE scans (event_id TEXT PRIMARY KEY, at TEXT NOT NULL)`)
	.events(["PackageScanned"])
	.on("PackageScanned", (e, ctx) =>
		Effect.succeed([
			SqlIntent.raw(ctx.sql`INSERT INTO scans (event_id, at) VALUES (${e.id}, ${e.payload.at})`, { writes: ["scans"] }),
		])
	)
	.build()

/** The declared projectors the drain steps. */
export const projectors = [Scans]
