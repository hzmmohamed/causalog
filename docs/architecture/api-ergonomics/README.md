# The study's sketch layer (retired)

Code for [`../api-ergonomics.md`](../api-ergonomics.md), now retired. It was the study's sketch: a thin layer over
the library's public API at `37365a9` (`sketch.ts`), with the company example rewritten on it (`Company.ts`,
`Checks.ts`), zooming in (`zoom.ts`), the type probes (`probes.ts`, `infer.ts`), the demo's day and zooming in as
tests (`day.test.ts`, `zoom.test.ts`), the type-cost comparison (`bench/`) and the script that checked them
(`check.sh`).

The API ergonomics batch (PR100–PR112, DR-65 to DR-73) built the shape into the library, and the library now holds
it: PR111, the batch's last API change, merged at `de8ca04`. The probes became the library's type tests
(`packages/graph-eventstore/src/test/*.test.types.ts`), the type-cost comparison became `pnpm bench:types`
(`packages/graph-eventstore/bench/types/`), and the rewritten example is
[`examples/company/src/Company.ts`](../../../examples/company/src/Company.ts) and its `Checks.ts`. The sketch no
longer type-checks against the library, so PR112 deleted its code; git keeps it (`git show de8ca04:docs/architecture/api-ergonomics/Company.ts`).
