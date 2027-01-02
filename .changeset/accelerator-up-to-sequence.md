---
"causalog": minor
---

An accelerator's context (`Accelerate.Context`) carries `upToSequence`, the frontier's sequence number. A
statement binds it to bound what it reads (`sequence_number <= ?`), rather than reading `upTo`'s encoding.
