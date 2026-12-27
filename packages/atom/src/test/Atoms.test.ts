// UI01: query atoms carry the answer with its frontier, `pendingLocal`,
// `lastSyncedAt` and `provisional`; a command atom returns the commit token,
// and the query atoms of its source in the same registry read after it.
// Over the memory store (`source: "local"`) and over `Api.clientInProcess`.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Stream } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import type { AsyncResult } from "effect/reactivity"
import { Actor } from "causalog"
import { EventStoreReader } from "causalog/store"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

import { CommandAtom, QueryAtom } from "../index.js"
import { actor, AddNote, NotebookApi, notebookRegistry, Notes } from "./fixture.js"

/** The memory store (with its sync ports) and the actor commands run as. */
const services = () => Layer.mergeAll(Memory.layer(notebookRegistry), Layer.succeed(Actor.Any, actor))

/** A store without sync ports: the memory store's reader alone. */
const readerOnly = () =>
	Layer.effect(EventStoreReader, Effect.service(EventStoreReader)).pipe(Layer.provide(Memory.layer(notebookRegistry)))

/** The first successful value of `atom` that satisfies `predicate`, with the atom mounted meanwhile. */
const until = <A, E>(
	registry: AtomRegistry.AtomRegistry,
	atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
	predicate: (a: A) => boolean
) =>
	AtomRegistry.toStreamResult(registry, atom).pipe(
		Stream.filter(predicate),
		Stream.runHead,
		Effect.map(Option.getOrThrow),
		Effect.timeout("2 seconds")
	)

/** Runs a command atom with `input` and waits for its result. */
const run = <I, A, E>(registry: AtomRegistry.AtomRegistry, atom: Atom.AtomResultFn<I, A, E>, input: I) =>
	Effect.suspend(() => {
		registry.set(atom, input)
		return AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true })
	})

describe("QueryAtom and CommandAtom over the memory store (source: local)", () => {
	it.effect("the answer carries its frontier; no sync ports: pendingLocal 0, lastSyncedAt none, not provisional", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(readerOnly())
			const notes = QueryAtom.make(Notes, {}, { source: "local", runtime })
			const unmount = registry.mount(notes)
			const first = yield* until(registry, notes, () => true)
			expect(first.value).toEqual([])
			expect(typeof first.frontier).toBe("string")
			expect(first.pendingLocal).toBe(0)
			expect(Option.isNone(first.lastSyncedAt)).toBe(true)
			expect(first.provisional).toBe(false)
			unmount()
			registry.dispose()
		})
	)

	it.effect("a command atom returns the commit token; the query atom's next answer includes the command's events", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(services())
			const notes = QueryAtom.make(Notes, {}, { source: "local", runtime })
			const addNote = CommandAtom.make(AddNote, { source: "local", runtime })
			const unmount = registry.mount(notes)
			yield* until(registry, notes, () => true)
			const success = yield* run(registry, addNote, { text: "first" })
			expect(typeof success.position).toBe("string")
			expect(success.ids.note).toBeDefined()
			const after = yield* until(registry, notes, (answer) => answer.value.length === 1)
			expect(after.value).toEqual(["first"])
			expect(after.frontier).toBe(success.position)
			unmount()
			registry.dispose()
		})
	)

	it.effect("a command atom's refusal is its failure", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(services())
			const addNote = CommandAtom.make(AddNote, { source: "local", runtime })
			const refused = yield* Effect.flip(run(registry, addNote, { text: 42 } as never))
			expect(refused._tag).toBe("InputInvalid")
			registry.dispose()
		})
	)

	it.effect("on a store with sync ports, pendingLocal counts the events not yet acknowledged and the answer is provisional", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(services())
			const notes = QueryAtom.make(Notes, {}, { source: "local", runtime })
			const addNote = CommandAtom.make(AddNote, { source: "local", runtime })
			const unmount = registry.mount(notes)
			const first = yield* until(registry, notes, () => true)
			expect(first.pendingLocal).toBe(0)
			expect(first.provisional).toBe(false)
			yield* run(registry, addNote, { text: "first" })
			yield* run(registry, addNote, { text: "second" })
			const after = yield* until(registry, notes, (answer) => answer.value.length === 2)
			// Authored here, never sent: both pending.
			expect(after.pendingLocal).toBe(2)
			expect(after.provisional).toBe(true)
			expect(Option.isNone(after.lastSyncedAt)).toBe(true)
			unmount()
			registry.dispose()
		})
	)
})

describe("QueryAtom and CommandAtom over Api.clientInProcess", () => {
	it.effect("the query atom calls the watch with { after: token } once a command atom of the same client succeeded", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(services())
			const inProcess = Api.clientInProcess(NotebookApi)
			const afters: Array<unknown> = []
			// The same client, recording what each watch was asked to read after.
			const client: typeof inProcess = {
				...inProcess,
				"Notes.watch": (input) => {
					afters.push(input.after)
					return inProcess["Notes.watch"](input)
				},
			}
			const notes = QueryAtom.make(Notes, {}, { source: client, runtime })
			const addNote = CommandAtom.make(AddNote, { source: client, runtime })
			const unmount = registry.mount(notes)
			const first = yield* until(registry, notes, () => true)
			expect(first.value).toEqual([])
			expect(first.pendingLocal).toBe(0)
			expect(first.provisional).toBe(false)
			const success = yield* run(registry, addNote, { text: "first" })
			const after = yield* until(registry, notes, (answer) => answer.value.length === 1)
			expect(after.value).toEqual(["first"])
			expect(afters).toEqual([undefined, success.position])
			unmount()
			registry.dispose()
		})
	)

	it.effect("a token is kept per source: a local command atom does not make a client's query atoms read after it", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(services())
			const inProcess = Api.clientInProcess(NotebookApi)
			const afters: Array<unknown> = []
			const client: typeof inProcess = {
				...inProcess,
				"Notes.watch": (input) => {
					afters.push(input.after)
					return inProcess["Notes.watch"](input)
				},
			}
			const notes = QueryAtom.make(Notes, {}, { source: client, runtime })
			const addNote = CommandAtom.make(AddNote, { source: "local", runtime })
			const unmount = registry.mount(notes)
			yield* until(registry, notes, () => true)
			yield* run(registry, addNote, { text: "first" })
			// The runtime's one store: the live watch sees the note without reading after the token.
			const after = yield* until(registry, notes, (answer) => answer.value.length === 1)
			expect(after.value).toEqual(["first"])
			expect(afters).toEqual([undefined])
			unmount()
			registry.dispose()
		})
	)
})

describe("#500: the query atom's position", () => {
	it.effect.fails("#500: a query atom's answer carries the position it read up to", () =>
		Effect.gen(function* () {
			const local = AtomRegistry.make()
			const notes = QueryAtom.make(Notes, {}, { source: "local", runtime: Atom.runtime(readerOnly()) })
			const unmountLocal = local.mount(notes)
			const first = yield* until(local, notes, () => true)
			// @ts-expect-error #500: not built yet
			expect(typeof first.position).toBe("string")
			expect("frontier" in first).toBe(false)
			unmountLocal()
			local.dispose()

			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(services())
			const written = QueryAtom.make(Notes, {}, { source: "local", runtime })
			const addNote = CommandAtom.make(AddNote, { source: "local", runtime })
			const unmount = registry.mount(written)
			yield* until(registry, written, () => true)
			const success = yield* run(registry, addNote, { text: "first" })
			const after = yield* until(registry, written, (answer) => answer.value.length === 1)
			// @ts-expect-error #500: not built yet
			expect(after.position).toBe(success.position)
			unmount()
			registry.dispose()
		})
	)
})
