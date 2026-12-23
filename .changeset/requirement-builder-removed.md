---
"causalog": minor
"@causalog/testing": minor
---

The requirement builder is removed (CM-5, DR-82). `Requirement.make` takes `over` only, at the root and in a kit: without it the call does not compile, and at run time it throws an error that names `over`. `Requirement.Builder`, its `.input()`, `.filters()`, `.resolvedFilters()` and `.validate()` are gone. A requirement's `over` is now always set, and its answer is always its query's. `FactReader` and the `facts` argument of a requirement's `definition` stay. `@causalog/testing`'s conformance case "a refused command appends nothing" now refuses with a requirement over a query whose `holds` is always false.

**Migrating:** write a requirement over a query, with `holds` as its condition on the answer. A check of the input alone goes in the command's input schema.

```text
// Before
Requirement.make("BookIsAvailable", { otherwise: refuse("BookAlreadyLoaned", "…") })
  .input(S.Struct({ book: S.String }))
  .filters(({ book }) => ({ loans: Filter.tag("BookLoaned").tracesTo(book, { via: "book" }) }))
  .validate((_input, context) => isEmpty(context.loans))

// After
const BookLoans = Query.make("BookLoans", {
  description: "How many times a book was loaned.",
  params: { book: Id("BookAdded") },
  sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
  fold: (f) => f.reduce(0, (count) => count + 1),
})
Requirement.make("BookIsAvailable", {
  over: BookLoans,
  holds: (loans) => loans === 0,
  otherwise: refuse("BookAlreadyLoaned", "…"),
})
```
