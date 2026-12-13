/**
 * Folds kept warm (QL03b, `docs/architecture/reducers.md` §5): a service that
 * answers a query from its warm table when that table is exactly at the
 * frontier asked for. `Queries.run` consults it first when it is in context
 * and falls back to its other engines (fold cache, SQL, reference) when it
 * answers `None`.
 *
 * The service is the read side only; the tables are written by a projector
 * (`projector/Warm.ts`), whose checkpoint tells whether a table covers a
 * frontier. Not exported by any published entry point: Q07 gives it its
 * policies and surface.
 *
 * @internal
 * @module
 */
import { Context } from "effect"

import type { Effect, Option } from "effect"
import type { Position } from "./Position.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { PersistedStorageError } from "./StoreErrors.js"

export class WarmFolds extends Context.Service<
	WarmFolds,
	{
		/**
		 * The answer of `query` for `params` as of `frontier`, read from its warm
		 * table; `None` when the query is not kept warm here or its table is not
		 * exactly at `frontier` (behind it, or past it).
		 */
		readonly read: (
			query: AnyQuery,
			params: unknown,
			frontier: Position
		) => Effect.Effect<Option.Option<unknown>, PersistedStorageError>
	}
>()("graph-eventstore/WarmFolds") {}
