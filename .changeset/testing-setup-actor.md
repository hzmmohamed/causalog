---
"@causalog/testing": minor
---

Every check that takes a `setup` accepts one that reads the actor, as `Verify.model` does: `Explore`, `Story`
(`given` and `fromCounterexample`), `Replicas`, `Rules` (`footprintSetup`) and `Shrink` take an
`Effect<_, _, EventStore | Actor>` and run it as the caller's actor, else the system actor `"causalog/testing"`.
One `setup` now serves them all, without wrapping it in `Actor.provide`.
