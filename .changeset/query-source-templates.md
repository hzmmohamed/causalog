---
"causalog": minor
---

A query's sources have a template (QL05, DR-79): `Query.make` calls `sources` once with a slot in place of each parameter (typed as the parameter, so a slot traces only to its own tag), and when the slots go only where an id goes (`tracesTo`, `only`), it keeps the filter expression as `query.template`. Its watch shapes are then read without calling the sources: `Model.make` checks a template's tags without probing it, and a command whose reads are all requirements over such queries has its footprint read without being run. Sources that read a parameter's value have no template and are still probed.
