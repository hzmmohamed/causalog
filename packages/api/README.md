# @causalog/api

The exposed surface of a [causalog](../causalog#readme) model: an RPC group of its exposed
commands and queries, served as one HTTP app (with its OpenAPI document and MCP tools), and typed clients over
HTTP or in process.

```sh
npm install causalog @causalog/api effect
```

The entry's API is listed in `api/causalog-api.api.md`. Peers: `causalog` and `effect`
(`^4.2.1`).

MIT — see [LICENSE](./LICENSE).
