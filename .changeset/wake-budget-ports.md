---
"causalog": minor
"@causalog/postgres": minor
---

The `Wake` and `Budget` ports (L03), in `causalog/store`.

`Wake` is how a host without a listener tells its drains that an append committed. `Wake.Signal` is an append's last position and the tags it stored (a schema, and each message a sink is sent is its JSON). `Wake.fromSinks({ near, now, debounce, interactiveTags })` returns the service's value: a signal with an INTERACTIVE tag is sent to `now` at once and only there; any other signal is sent to `near` at once when no window is open, and the signals inside the `debounce` window that send opened are sent once more at its end, as one message with the latest position. `notify` never fails: a sink that fails or dies is logged and still sent its next message. `Wake.layerNone` sends nothing, for a store that LISTENs or a drain that polls. Inside the package (the projector runtime is on no published entry yet), `Freshness.interactiveTags(projectors)` gives the tags the declared INTERACTIVE projectors read, sorted, each once.

`Budget` is how long the current invocation has left: `Budget.layerFixed(duration)`, or `Budget.layerUntil(deadline)` (an Effect `DateTime`; zero once it has passed). The drain (`Drain.run`, internal too) without a `budget` reads it when it starts and requires it in context: there is no default. A `budget` passed to the run wins. `Drain.runAll` still takes its budget.

`@causalog/postgres` (breaking): `onAppended` is given a `Wake.Signal` (`{ position, tags }`, the tags the append stored) in place of the last sequence number, so `onAppended: wake.notify` wires a wake. A failure or a defect of the hook is logged and never fails the append. Migration: read `signal.position` (a `Position`, as `sequencePosition(n)` makes) where the hook read the number.
