---
title: "Command line"
---

# Command line

`@causalog/api` ships a `causalog` command that talks to a served `Api` over its [HTTP surface](./serve): it
lists the commands and queries, runs a command, and runs or watches a query. It needs nothing but the `Api`'s URL.

```sh
npm install @causalog/api          # or run it once: npx -p @causalog/api causalog --help
```

## Where the Api is

Every subcommand takes the URL from, in order:

| Source | Example |
|---|---|
| `--url <url>` | `causalog describe --url http://localhost:3000` |
| `--outputs <file>`: the `url` in a stack's outputs, read as JSON (the nearest `url` key, which must be the only one at its level) | `causalog describe --outputs outputs.json` with `{ "url": "https://…workers.dev" }` |
| the `GES_URL` environment variable | `GES_URL=http://localhost:3000 causalog describe` |

`--token <token>` (or `GES_TOKEN`) is sent as `Authorization: Bearer <token>`, for an `Api` whose request
context reads it.

## Subcommands

```sh
causalog describe
#   Commands (causalog run <Command> --input '<json>')
#     LoanBook(book, member, day)
#         Lends a book to a member; refused while the book is on loan.
#   …
#   Queries (causalog query|watch <Query> --params '<json>')
#     LoansOfMember(member)
#         The loans a member took, with the book of each.
#   …

causalog run LoanBook --input '{"book":"bciq…","member":"bciq…","day":"2026-12-14"}'
#   { "ids": { "loan": "bciq…" }, "appended": ["bciq…"], "position": "…", … }

causalog query LoansOfMember --params '{"member":"bciq…"}'
#   { "value": [{ "loan": "bciq…", "book": "bciq…" }], "frontier": "…" }

causalog watch LoansOfMember --params '{"member":"bciq…"}'
#   {"value":[],"frontier":"…"}
#   {"value":[{"loan":"bciq…","book":"bciq…"}],"frontier":"…"}
```

- `describe` reads `GET /openapi.json`: each exposed command and query, its input fields (`?` marks an optional
  one) and its `description`.
- `run` posts `--input` (default `{}`) to `/commands/<Command>` and prints the answer as JSON.
- `query` posts `--params` (default `{}`) to `/queries/<Query>` and prints `{ value, frontier }`.
- `watch` reads `GET /queries/<Query>/watch` (Server-Sent Events) and prints each answer as it changes, one JSON
  value per line, until the server closes the stream or you stop it: pipe it into `jq` or a script.

## Exit codes

| Code | When |
|---|---|
| 0 | success |
| 2 | a refusal: a requirement of the command failed. Standard error has its tag, requirement and message: `refused: BookAlreadyLoaned (BookIsAvailable): This book is on loan.` |
| 1 | anything else: no URL, the server cannot be reached, an input that does not decode (`InvalidInput: …`), an unknown command, a storage failure |

## In a program or a test

`@causalog/api/cli` is the same tool as a module (`effect/cli` stays out of `@causalog/api` itself):
`main(args, { fetch, env, readFile })` runs it and answers the exit code, and `layerNode` is what it needs on
Node. Passing `fetch` from `Http.toWebHandler(api, storeLayer)` runs it against an `Api` in process, with no
network.
