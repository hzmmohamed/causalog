/**
 * The projection packages' kit: helpers `@causalog/projection-postgres` builds on, the parsed statement tree
 * (`Ast`), SQL quoting (`SqlText`) and the event that created a row (`CreatingEvent`). Not public API: an application imports `@causalog/projection`.
 */
export * as Ast from "../Ast.js"
export * as CreatingEvent from "../CreatingEvent.js"
export * as SqlText from "../SqlText.js"
