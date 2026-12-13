/**
 * Folds: how a query turns its sources' events into an answer
 * (`docs/architecture/queries.md` §1). A query's `fold` takes a {@link FoldKit}
 * typed by the sources' events and returns one of these:
 *
 *     fold: (f) => f.reduce(Loans.empty, Loans.apply)
 *
 * Every fold sees the events in `(occurredAt, id)` order, a total order every
 * store can produce, so a `reduce` gives the same answer on every store.
 * `exists`, `count` and `list` are order-independent by construction; a
 * `reduce` is checked by `Verify.orderIndependent` (V04). `rows` (the intent
 * algebra) comes with T36a.
 *
 * Each fold also has an incremental form ({@link Incremental}, Q06): a state a
 * fold cache keeps at a frontier and advances with the events after it.
 */
import { DateTime, Option } from "effect"

/** Which fold a {@link Fold} is: faster paths (fold caches, SQL) key on it. */
export type FoldKind = "exists" | "count" | "list" | "reduce"

/**
 * A fold over events of type `Ev` giving an answer of type `A`. `run` takes
 * the events already in `(occurredAt, id)` order; the reference engine
 * (`Queries.run`) sorts them.
 */
export interface Fold<A, Ev = never> {
	readonly _tag: "Fold"
	readonly kind: FoldKind
	readonly run: (events: ReadonlyArray<Ev>) => A
	/**
	 * The fold's incremental form, which a fold cache (`FoldCache`, Q06) keeps
	 * and advances. Absent: the fold is always answered from scratch.
	 */
	readonly incremental?: Incremental<A, Ev>
}

/**
 * A fold as a state kept at a frontier (`docs/architecture/queries.md` §11,
 * Q06): `answer(advance(empty(), events))` is `run(events)` for events in
 * `(occurredAt, id)` order, and advancing a state with the events after its
 * frontier gives the state of all of them, or `None` when it cannot.
 *
 * - `exists`, `count`, `list` and the reducers (`docs/architecture/reducers.md`
 *   §3.2, whose states are their `(empty, add, answer)` triples) always
 *   advance: their answer does not depend on the order events arrive in.
 *   `list` keeps its state sorted by `(occurredAt, id)`.
 * - `reduce` advances only when every new event sorts after the last one its
 *   state folded; otherwise (a late event with an earlier `occurredAt`) it
 *   returns `None` and the cache refolds from scratch.
 *
 * The state is opaque to the cache: only the fold that made it reads it.
 */
export interface Incremental<A, Ev = never> {
	/** The state of no events. */
	readonly empty: () => unknown
	/**
	 * `state` advanced by `events`, which are in `(occurredAt, id)` order and
	 * none of which the state has seen; `None` when it cannot be (refold).
	 */
	readonly advance: (state: unknown, events: ReadonlyArray<Ev>) => Option.Option<unknown>
	/** The answer of a state. */
	readonly answer: (state: unknown) => A
}

/** An event's place in `(occurredAt, id)` order. */
interface Stamp {
	readonly at: number
	readonly id: string
}

const stampOf = (event: unknown): Stamp => {
	const e = event as { readonly occurredAt: DateTime.Utc; readonly id: string }
	return { at: DateTime.toEpochMillis(e.occurredAt), id: e.id }
}

const compareStamps = (a: Stamp, b: Stamp): number =>
	a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0

/**
 * The folds a query's `fold` can build, typed by the events its sources
 * select. A kit rather than free functions because TypeScript does not carry
 * the event type from `sources` into a lambda nested in a separate generic
 * call (finding R2B-10): with `fold: (f) => f.reduce(…)` the step's event is
 * typed.
 */
export interface FoldKit<Ev> {
	/** Whether any event matches. */
	readonly exists: () => Fold<boolean, Ev>
	/** How many events match. */
	readonly count: () => Fold<number, Ev>
	/** One value per event, in `(occurredAt, id)` order. */
	readonly list: <A>(f: (event: Ev) => A) => Fold<ReadonlyArray<A>, Ev>
	/** `init` folded with `step` over the events in `(occurredAt, id)` order. */
	readonly reduce: <S>(init: S, step: (state: S, event: Ev) => S) => Fold<S, Ev>
}

const exists = <Ev>(): Fold<boolean, Ev> => ({
	_tag: "Fold",
	kind: "exists",
	run: (events) => events.length > 0,
	incremental: {
		empty: () => false,
		advance: (state, events) => Option.some((state as boolean) || events.length > 0),
		answer: (state) => state as boolean,
	},
})

const count = <Ev>(): Fold<number, Ev> => ({
	_tag: "Fold",
	kind: "count",
	run: (events) => events.length,
	// Exactly once per event: a cache reads only the events after its frontier.
	incremental: {
		empty: () => 0,
		advance: (state, events) => Option.some((state as number) + events.length),
		answer: (state) => state as number,
	},
})

/** `list`'s state: each event's value with its stamp, in `(occurredAt, id)` order. */
type ListState<A> = ReadonlyArray<{ readonly stamp: Stamp; readonly value: A }>

/** Two runs in `(occurredAt, id)` order merged into one. */
const mergeSorted = <A>(a: ListState<A>, b: ListState<A>): ListState<A> => {
	if (a.length === 0) return b
	if (b.length === 0) return a
	// The common case: every new event sorts after the state's last.
	if (compareStamps(a[a.length - 1].stamp, b[0].stamp) < 0) return [...a, ...b]
	const out: Array<ListState<A>[number]> = []
	let i = 0
	let j = 0
	while (i < a.length && j < b.length) out.push(compareStamps(a[i].stamp, b[j].stamp) <= 0 ? a[i++] : b[j++])
	while (i < a.length) out.push(a[i++])
	while (j < b.length) out.push(b[j++])
	return out
}

const list = <Ev, A>(f: (event: Ev) => A): Fold<ReadonlyArray<A>, Ev> => ({
	_tag: "Fold",
	kind: "list",
	run: (events) => events.map((event) => f(event)),
	incremental: {
		empty: () => [],
		advance: (state, events) =>
			Option.some(
				mergeSorted(
					state as ListState<A>,
					events.map((event) => ({ stamp: stampOf(event), value: f(event) }))
				)
			),
		answer: (state) => (state as ListState<A>).map((entry) => entry.value),
	},
})

/** `reduce`'s state: the folded value and the stamp of the last event folded. */
interface ReduceState<S> {
	readonly value: S
	readonly last: Stamp | undefined
}

const reduce = <Ev, S>(init: S, step: (state: S, event: Ev) => S): Fold<S, Ev> => ({
	_tag: "Fold",
	kind: "reduce",
	run: (events) => events.reduce(step, init),
	incremental: {
		empty: (): ReduceState<S> => ({ value: init, last: undefined }),
		advance: (state, events) => {
			const { value, last } = state as ReduceState<S>
			if (events.length === 0) return Option.some(state)
			// Sound only if the new events all come after what was folded: a late
			// event with an earlier `occurredAt` would land in the middle.
			if (last !== undefined && compareStamps(stampOf(events[0]), last) <= 0) return Option.none()
			return Option.some({
				value: events.reduce(step, value),
				last: stampOf(events[events.length - 1]),
			} satisfies ReduceState<S>)
		},
		answer: (state) => (state as ReduceState<S>).value,
	},
})

const byOccurredAtThenId = (
	a: { readonly occurredAt: DateTime.Utc; readonly id: string },
	b: { readonly occurredAt: DateTime.Utc; readonly id: string }
): number => {
	const at = DateTime.toEpochMillis(a.occurredAt) - DateTime.toEpochMillis(b.occurredAt)
	return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * `fold` over `events` in any order: they are put in `(occurredAt, id)` order
 * first. The reference engine (`Queries.run`) and a requirement over a query
 * (`Requirement.make`, Q04) answer with it.
 */
export const runInOrder = <A, Ev extends { readonly occurredAt: DateTime.Utc; readonly id: string }>(
	fold: Fold<A, Ev>,
	events: Iterable<Ev>
): A => fold.run(inOrder(events))

/** @internal. `events` in `(occurredAt, id)` order, as a fresh array. */
export const inOrder = <Ev extends { readonly occurredAt: DateTime.Utc; readonly id: string }>(
	events: Iterable<Ev>
): Array<Ev> => Array.from(events).sort(byOccurredAtThenId)

/** The fold kit, at any event type: a query's `fold` is called with it. */
export const foldKit = <Ev>(): FoldKit<Ev> => ({ exists, count, list, reduce })
