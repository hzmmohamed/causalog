# Compatibility

The `alchemy` versions `@causalog/alchemy` is tested against. The peer range in `package.json` covers the
versions marked **pinned**; the weekly canary (`.github/workflows/alchemy-canary.yml`) type-checks, builds and runs
the smoke against `alchemy@latest` and adds a row here when it passes on a new version. The pinned symbol list is in
`src/internal/alchemy.ts`, the only file that imports Alchemy (DR-09).

| alchemy | effect | Date | Result | Notes |
|---|---|---|---|---|
| 2.0.0-beta.88 | 4.2.1 | 2026-12-11 | pass, **pinned** | alchemy peers on `effect ~4.2.0`; type-check, build, smoke (L04) |
| 2.0.0-beta.88 | 4.2.1 | 2026-12-11 | pass, **pinned** | with `@alchemy.run/cloudflare` 2.0.0-beta.88 (peers on the exact `alchemy`; workerd 1.20261117.1): `Hyperdrive` pinned, `examples/company` under `alchemy dev` (L05a) |
| 2.0.0-beta.88 | 4.2.1 | 2026-12-11 | pass, **pinned** | with `@alchemy.run/cloudflare` 2.0.0-beta.88 (peers on the exact `alchemy`; workerd 1.20261117.1): `serve`: `examples/company` under `alchemy dev`, the HTTP client and `McpClient` against one Worker (L13) |
| 2.0.0-beta.88 | 4.2.1 | 2027-01-01 | pass, **pinned** | with `@alchemy.run/aws` 2.0.0-beta.88: `Lambda` pinned (`HandlerContext`), `SQS.consumeQueueMessages` with stand-in bindings, no AWS account (L06) |
| 2.0.0-beta.88 | 4.2.1 | 2027-01-01 | pass, **pinned** | with `@alchemy.run/aws` 2.0.0-beta.88: `CloudWatch` pinned (`Alarm`), declared in a stand-in stack, no AWS account (L15) |
| 2.0.0-beta.88 | 4.2.1 | 2027-01-02 | pass, **pinned** | with `@alchemy.run/cloudflare` 2.0.0-beta.88: `declareHostClass`, `placeObjects` and `DurableObjectState` pinned (`Workers/ObjectHost`, `Workers/DurableObjectState`), the unit's class run by a stand-in host, no account (L09a) |
