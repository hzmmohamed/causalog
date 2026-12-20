---
"@causalog/api": minor
---

The `causalog` CLI reads its URL and token from `CAUSALOG_URL` and `CAUSALOG_TOKEN` (#364, AP-11); `GES_URL` and `GES_TOKEN` are no longer read.

**Migrating:** rename the variables in your shell, CI and `.env` files: `GES_URL` → `CAUSALOG_URL`, `GES_TOKEN` → `CAUSALOG_TOKEN`.
