/**
 * The test actor for fixtures (I02, from A02): a person with account
 * `"test-account"` who signed in with a password (`SINGLE`) at the epoch, with
 * the application's type as `app`. It is `Actor.test` from `causalog`.
 *
 *     Commands.run(LoanBook, input).pipe(Actor.provide(testActor({ name: "Mary" })))
 *
 * @module
 */
import { Actor } from "causalog"

/** A person for fixtures, with `app` and any field of `Actor.make`'s options overridden. */
export const testActor: typeof Actor.test = Actor.test
