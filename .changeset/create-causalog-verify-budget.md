---
"create-causalog": patch
---

The new project's `Verify.model` options are `{ setup, probeSetup, budget: "small", seed: 1 }`, and its verify test also runs `Verify.stores` on `Memory.layerTest` (the getting-started guide's end state, #372).
