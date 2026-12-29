---
"causalog": minor
"@causalog/api": minor
"@causalog/kv": minor
"@causalog/sync": patch
"@causalog/testing": patch
"@causalog/sqlite": patch
"@causalog/postgres": patch
"@causalog/atom": patch
"@causalog/alchemy": patch
"@causalog/auth-oidc": patch
"@causalog/projection": patch
"@causalog/projection-postgres": patch
"@causalog/projection-postgraphile": patch
"@causalog/projection-hosting": patch
"json-logic-effect": patch
---

Declarations that keep their names.

- **A library on causalog can emit its own declarations.** A project with `declaration: true` that exports a kit
  (`export const { Command, Query, Filter, Id } = Model.kit(registry)`), a model (`Model.make`), an Api
  (`Api.make`), its MCP layer or a function of `Api.confirm` now emits; it failed with TS4023 ("… cannot be
  named") and TS2883. The annotation that `export const library: Model.Model<…>` needed is gone.
- **Each package publishes its declarations one file per module**, beside its JavaScript (`dist/Model.d.ts`,
  `dist/Command.d.ts`), no longer bundled into hashed chunks. A type error names the type by its own name
  (`DraftEventChain<…>`, not `import("…/dist/sync-ports-DedAG1WX").aD<…>`), go-to-definition lands in the
  type's own file, and an editor's hover over a namespace member (`Queries.run`, `Registry.define`,
  `Sync.layerHub`) shows its comment and example.
- **A types-only subpath per package, `<package>/types/<Module>`** (`causalog/types/Command`), is where a user's
  emitted declarations name a type that no entry exports by name (`import("causalog/types/Command").Make`). It has
  no JavaScript; import from the package's entries as before. It is internal: not public API. Every package has
  it but `@causalog/alchemy`, whose subpaths are named after a cloud.
- **An id typed through `import` is the same type as one typed through `require`.** The brand of `EventId` is
  keyed by a string (`"~causalog/EventId"`), not a `unique symbol` that the ESM and CommonJS declarations each
  declared, so an id passed from a `.mts` file to a `.cts` file's function is accepted.
- **`Kv.Backing` is a type and a value, not a class** (`@causalog/kv`). `Kv.Backing` is the interface an
  application's backing implements (an object literal, or a class that `implements Kv.Backing`), and
  `Kv.Backing.memory()` is the memory one, as before. `typeof Kv.Backing` is `"object"`.

**Migrating:** `class Mine extends Kv.Backing` becomes `class Mine implements Kv.Backing`, and
`x instanceof Kv.Backing` has no replacement (check the members instead). Nothing else changes for a user.
