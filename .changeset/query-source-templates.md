---
"graph-eventstore": minor
---

A query's `sources` may be given as a template (QL05, DR-74): `sources: { template: (p) => Filter.tag("CaseResolved").tracesTo(p.case, { via: "case" }) }`. The template is called once, with a slot in place of each parameter (typed as the parameter, so a slot traces only to its own tag), and may only place a parameter where an id goes (`tracesTo`, `only`); anything else throws when the query is made. The query answers exactly as its function form, and carries the filter expression as `query.template`, so its watch shapes are read without calling its sources: `Model.make` checks a template's tags without probing it, and a command whose reads are all requirements over template queries has its footprint read without being run. The function form is unchanged and is still probed.
