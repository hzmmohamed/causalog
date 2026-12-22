/**
 * Folds kept warm (`docs/architecture/reducers.md` §5): a service that
 * answers a query from its warm table when that table is exactly at the
 * frontier asked for. `Queries.run` consults it first when it is in context
 * and falls back to its other engines (fold cache, SQL, reference) when it
 * answers `None`.
 *
 * The service is the read side only; the tables are written by a projector
 * (`projector/Warm.ts`), whose checkpoint tells whether a table covers a
 * frontier. Not exported by any published entry point: a host provides it
 * with `Materialize.layer` (Q07), which keeps the tables its policies ask for.
 *
 * @internal
 * @module
 */
import { Context } from "effect"

import type { Effect, Option } from "effect"
import type { Position } from "./Position.js"
import type { Query } from "./Query.js"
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
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any query (`AnyQuery`, named here without `QueryRegistry`: the root's declarations reach this module)
			query: Query<string, any, any, any>,
			params: unknown,
			frontier: Position
		) => Effect.Effect<Option.Option<unknown>, PersistedStorageError>
	}
>()("causalog/WarmFolds") {}
