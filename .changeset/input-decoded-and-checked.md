---
"causalog": minor
"@causalog/api": minor
"@causalog/atom": minor
"@causalog/testing": minor
"create-causalog": patch
---

Input decoded and checked (CM-3, QR-1, DX-6, RG-7, FL-4, AP-9, AP-10).

`Commands.run`, `Commands.plan` and `Commands.runPlan` take the command's **decoded** input (`Schema.Type`), so each id is typed by its tag and a member's id passed as a book's no longer compiles. The input is still checked when it runs: `run` encodes it with the command's schema and the run decodes it, so `Id.existing` still looks every id up. `CommandAtom`'s input and `@causalog/testing`'s `Story` input (`InputOf`) follow.

A failed decode is the new root error **`InputInvalid`** (`{ message, command?, query?, path }`, HTTP 400), not `SchemaError`: `path` is the field, and the message names the command or query, the field and, for an id, its tag (`LoanBook: input field "book" (an id of a BookAdded event) is invalid: …`). `Queries.run` and `Queries.watch` now check their parameters too, and fail with it instead of dying (their error type gains `InputInvalid`, and so does `Rewrite.verify`'s and the local query atom's `LocalError`). `@causalog/api` answers it as it is, over RPC, HTTP and MCP, so a client reads the same error as code in process; its own `InvalidInput` is removed.

`Registry.define` repeats its type's checks when it runs (an actor key that names no backlink, a backlink to no tag, `"content"` or `"content-per-run"` without an actor, a `oneFactPer` key that names nothing) and throws one `Registry.RegistryInvalid` whose `problems` lists every problem found, each naming its tag. `Filter.tag` refuses a tag the registry does not hold, listing the tags it has, and a backlink path that leads nowhere names the backlinks there are and the tag it failed on.

`Api.make` throws one `Api.ApiInvalid` listing every problem, and a command of the model's name made a second time is now called a different definition (it said the model had none). `Api.make(model, { expose, debug: true })` keeps an internal error's detail on the wire, for development: a defect's text and a statement the store rejected reach the caller in the 500 answer and the RPC defect. Off by default.

The template's `AGENTS.md` rule 6 now says `Commands.run` takes the decoded input.

**Migrating:**

```ts
// Before: a plain string passed as an id
yield* Commands.run(LoanBook, { book: "b…", member })
Effect.catchTag("SchemaError", …)        // Commands.run's bad input
import { InvalidInput } from "@causalog/api"

// After: ids come from results (`.ids.book`), typed by their tag
yield* Commands.run(LoanBook, { book: added.ids.book, member })
Effect.catchTag("InputInvalid", (e) => …) // e.path, e.command
import { InputInvalid } from "causalog"
```
