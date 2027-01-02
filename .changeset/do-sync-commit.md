---
"@causalog/do": minor
---

A synchronous commit on a Durable Object (C04): each `sql.withTransaction` of `DurableObjectSql.layer` is one
`storage.transactionSync()`.

- **No other task of the object runs inside a commit.** The effect, and every fibre it forks, runs to its end inside
  `transactionSync`, so every write of the SQLite store (an append, a replicated chain, a delete, a sync outcome, a
  rewrite's swap) is atomic by construction, and subscribers hear it once the commit has returned. It no longer goes
  through `storage.transaction()`.
- **A commit cannot wait.** A step inside `sql.withTransaction` that is not synchronous (a promise, a sleep) stops the
  commit, discards what it wrote, and dies with a defect saying so. Wait before the transaction or after it.
- **A transaction inside another works.** It is a nested `transactionSync`: when it fails it discards only its own
  writes, and the outer one goes on if the failure is caught. It was refused with a `SqlError`; two appends inside one
  `sql.withTransaction` now commit together.
