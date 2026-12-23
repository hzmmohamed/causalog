---
"@causalog/testing": minor
---

`Story` names commands by value (TE-6, TE-7). `when(command, input)` takes a command of the model
(`Library.commands.LoanBook`), and the command types the story: the input is its encoded input, with a
`Story.ref(name)` wherever it takes a string (an id, encoded), so a misspelt field does not compile; `then` names tags of its `emits`;
`refused` names errors its requirements refuse with. `given(command, input, { as })` runs a command of the model at
logical time 0: `as` names the one event it appends, or is a record from the names its chain gives its events to
refs (`{ as: { member: "mary" } }`); a refused given stops the story. Every given runs at logical time 0, so givens
that append the same event, whatever their commands, append it once: a given (by command or chain) that would name
it a second time, under another name, stops the story and says why, as does a name given twice to different
events. A `when` with a given's command and input appends nothing new, and its failure names the given. A counterexample's story prints its commands
as `.when(Library.commands.LoanBook, …)`. The guide has a page for `Story` (`guide/stories`). New types:
`Story.InputOf`, `Story.EmitsOf`, `Story.RefusalsOf`, `Story.NodesOf`, `Story.GivenAs`, `Story.WithRefs`.

**Breaking:** `when` no longer takes a command's name: `.when("LoanBook", input)` becomes
`.when(Library.commands.LoanBook, input)`, and a name passed at run time throws. `Story`'s second type parameter is
the model's command definitions, not their names, and a third types the last `when`'s outcome. The `Given` union
gains a `Command` member (a given by command), so an exhaustive switch over its `_tag` needs a case for it. A story pasted from
an earlier report takes the same rewrite.
