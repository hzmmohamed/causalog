---
"causalog": patch
---

A connection error from the driver is transient (E03, #228). `isTransientError` is true for a `SqlError` whose `reason._tag` is `ConnectionError` (along the `cause` chain), whatever its message, so `retryTransient` retries a connection `@effect/sql-pg` retired after an unconfirmed cancellation. `transientCode` reports `ConnectionError` when no failure carries a SQLSTATE or socket code. An `AuthenticationError` or any other reason stays non-transient.
