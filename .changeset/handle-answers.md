---
"causalog": minor
---

A command's `handle` gets `{ answers }` beside `{ reads }` (AE12): the answer each requirement `requires` lists was checked against, keyed by the requirement's name and typed by its query's answer (`undefined` for a builder requirement), so a handler backlinks the fact a requirement saw instead of folding the events again: `handle: (input, chain, { answers }) => chain.add("return", { …, backlinks: { loan: answers.BookIsOnLoan.at(-1)! } })`. The pipeline passes the answers it computed for the check; nothing is read twice. A requirement listed twice in `requires` (of `Command.make` or `Command.record`) no longer compiles, as well as being refused at definition. A requirement description's `validate` now returns `{ outcome, answer }` (`Requirement.Checked`) instead of the outcome alone.
