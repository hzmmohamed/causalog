/**
 * Folds kept warm (`docs/architecture/reducers.md` §5): a service that
 * answers a query from its warm table when that table is exactly at the
 * frontier asked for. `Queries.run` consults it first when it is in context
 * and falls back to its other engines (fold cache, SQL, reference) when it
 * answers `None`.
 *
 * The service is the read side only; the tables are written by a projector
 * (`Warm.ts` in `@causalog/projection-postgres`), whose checkpoint tells
 * whether a table covers a frontier. A host provides it with that package's
 * `Warm.layer`, which keeps the tables the queries' policies ask for.
 *
 * @internal
 * @module
 */
import { Context } from "effect"

import type { Effect, Option } from "effect"
import type { Position } from "./Position.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { StorageFailure } from "./StoreErrors.js"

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
		) => Effect.Effect<Option.Option<unknown>, StorageFailure>
		/**
		 * The answer of a query read from a declared projector's tables (`Query.declared`) for `params`, with the
		 * projector's checkpoint (the last sequence its tables include), read together; `None` when this layer does
		 * not keep the query.
		 */
		readonly declared?: (
			query: AnyQuery,
			params: unknown
		) => Effect.Effect<Option.Option<{ readonly value: unknown; readonly checkpoint: number }>, StorageFailure>
	}
>()("causalog/WarmFolds") {}
