/**
 * The hub over SQLite and a held event whose read-time migration reads an
 * ancestor this build cannot decode: the event is held all the same, so
 * `FetchEvent` does not answer that it is absent. The store refuses the read
 * (the ancestor's row does not decode), which the hub answers as its own fault.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"

import { Sqlite } from "../index.js"
import { SyncServer } from "../../../sync/src/hub/SyncServer.js"
import { trustedServer } from "../../../sync/src/test/trustedServer.js"
import { oldTrip, registry, route, seed } from "../../../causalog/src/test/registryEvolutionFixtures.js"

const hubLayer = () =>
	Layer.fresh(trustedServer).pipe(
		Layer.provideMerge(Sqlite.layer(registry)),
		Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))
	)

describe("the hub over SQLite and an ancestor that does not decode", () => {
	it.effect("FetchEvent of the held event that reads it is not EventNotFound", () =>
		Effect.gen(function* () {
			yield* seed
			// The old trip's `network` is migrated through its route: make the route's row undecodable.
			const sql = yield* SqlClient.SqlClient
			yield* sql`UPDATE events SET payload = ${JSON.stringify({ name: 5 })} WHERE id = ${route.id}`

			const exit = yield* Effect.exit((yield* SyncServer).fetchEvent({ eventId: oldTrip.id }))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.hasFails(exit.cause)).toBe(false)
				expect(Cause.hasDies(exit.cause)).toBe(true)
			}
		}).pipe(Effect.provide(hubLayer()))
	)
})
