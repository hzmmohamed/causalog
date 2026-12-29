---
"causalog": patch
---

An example on every function of the core's store entries, and since when and how settled each of their names is
(DX-2, X-6).

- **Every function of `causalog/memory`, `causalog/store`, `causalog/store/authoring` and `causalog/sync-ports` has
  an example** in its own comment, in Effect's layout (an `**Example**` line, then a `ts` block), and each example
  compiles: the memory store, export and import, the device clock, footprints, the draft chain, filters, hashing,
  the backlink helpers, pending chains and the sync ports' two functions.
- **Every TypeScript block in those modules' comments compiles.** The draft chain's, the registry's evolution
  methods', the path agreement's and `withAncestors`'s were fragments; they are now whole modules in the guide's
  library domain.
- **Every name says `@since 0.1.0` and how settled it is:** `causalog/memory` and `causalog/store` are `@public`;
  `causalog/store/authoring` and `causalog/sync-ports` are `@experimental`, and may change in any release.

Comments only: no code or type changed.
