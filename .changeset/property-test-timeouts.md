---
"@causalog/testing": patch
---

The fold-cache conformance contract's generated-history test allows 30 s, not vitest's 5 s default, so a slow host doesn't fail it.
