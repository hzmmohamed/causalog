/**
 * Reducers (QL03a, `docs/architecture/reducers.md`): the names a caller may need beside the fold kit, which
 * builds them (`fold: (f) => f.all({ n: f.count(), last: f.latest("Tag", "payload.at") })`). The kit's members
 * are typed from the sources, so most code names none of these.
 *
 * Declared here as aliases rather than re-exported, so the bundled declarations keep them types.
 *
 * @module
 */
import type * as Fold from "./Fold.js"
import type * as R from "./Reducer.js"

export { ReducerKeyUnresolved, ReducerValueNotInteger } from "./Reducer.js"

/** A reducer: a fold whose description is data, usable in `all` and as a `groupBy`'s inner. */
export type Reducer<A, Ev = never> = R.Reducer<A, Ev>
/** A reducer over the events of tag `T`, which a revoker can exclude. */
export type Excludable<A, Ev, T extends string> = R.Excludable<A, Ev, T>
/** A reducer, as data (`reducers.md` §2.6). */
export type Spec = R.ReducerSpec
/** A fold whose logic is data: a reducer's spec, or a `list` of selectors. */
export type FoldSpec = R.FoldSpec
/** A `list` written as a record of selectors. */
export type ListSpec = R.ListSpec
/** Who excludes a candidate. */
export type Exclusion = R.Exclusion
/** A selector over events of type `E`. */
export type Selector<E> = R.Selector<E>
/** The value selector `S` reads from an event of type `E`. */
export type Selected<E, S> = R.Selected<E, S>
/** Why an answer is what it is (`Queries.run(q, p, { explain: true })`). */
export type Witness = R.Witness
/** The answer of a fold or reducer. */
export type AnswerOf<F> = R.AnswerOfReducer<F>
/** What a fold may read beyond its events (`groupBy`'s ancestors). */
export type Context = Fold.FoldContext
