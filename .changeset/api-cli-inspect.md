---
"@causalog/api": minor
---

`causalog inspect` (DX01): a model module, by path, inspected locally (no server). `causalog inspect <module> <Query>` prints the query's sources as a GQL pattern (`Query.describe`); with `--params '<json>'` it also prints the answer, its frontier and the events the query folded there, read from the store `main` is given (`MainOptions.store`, new: a Layer providing `EventStore`). `--footprints` prints the footprint report of the model's commands (`Footprint.report`). `--verify` runs `Verify.model` with the module's optional `verify` export as its options (Verify's defaults without one) and prints each broken rule's shrunk counterexample as a Mermaid flowchart, exiting 1, or that there is no counterexample. `@causalog/testing` is imported only for `--verify`, from your project: it is an optional peer dependency.
