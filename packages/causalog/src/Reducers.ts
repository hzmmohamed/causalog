/**
 * Reducers (QL03a, `docs/architecture/reducers.md`): the names a caller may need beside the fold kit, which
 * builds them (`fold: (f) => f.all({ n: f.count(), last: f.latest("Tag", "payload.at") })`). The kit's members
 * are typed from the sources, so most code names none of these.
 *
 * @module
 */
export type {
	AnswerOfReducer as AnswerOf,
	Excludable,
	Exclusion,
	FoldSpec,
	ListSpec,
	Reducer,
	ReducerSpec as Spec,
	Selected,
	Selector,
	Witness,
} from "./Reducer.js"
export type { FoldContext as Context } from "./Fold.js"
export { ReducerKeyUnresolved, ReducerValueNotInteger } from "./Reducer.js"
