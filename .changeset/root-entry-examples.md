---
"causalog": patch
---

Every function of the root entry and of the kit (`Model.kit`) has an example in its comment, in Effect's layout
(an `**Example**` line, then a TypeScript block). Each one is a whole module that type-checks against the library,
and runs on the guide's model. Every name of the root entry says `@since 0.1.0` and `@public`. The comments'
other TypeScript blocks, module headers included, compile too. Only comments changed.
