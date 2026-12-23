---
"@causalog/testing": minor
---

`Story` names commands by value (TE-6, TE-7). `when(command, input)` takes a command of the model
(`Library.commands.LoanBook`), and the command types the story: the input is its encoded input, with a
`Story.ref(name)` wherever it takes an id, so a misspelt field does not compile; `then` names tags of its `emits`;
`refused` names errors its requirements refuse with. `given(command, input, { as })` runs a command of the model at
logical time 0: `as` names the one event it appends, or is a record from the names its chain gives its events to
refs (`{ as: { member: "mary" } }`); a refused given stops the story. A counterexample's story prints its commands
as `.when(Library.commands.LoanBook, …)`. The guide has a page for `Story` (`guide/stories`). New types:
`Story.InputOf`, `Story.EmitsOf`, `Story.RefusalsOf`, `Story.NodesOf`, `Story.GivenAs`, `Story.WithRefs`.

**Breaking:** `when` no longer takes a command's name: `.when("LoanBook", input)` becomes
`.when(Library.commands.LoanBook, input)`, and a name passed at run time throws. `Story`'s second type parameter is
the model's command definitions, not their names, and a third types the last `when`'s outcome. A story pasted from
an earlier report takes the same rewrite.
