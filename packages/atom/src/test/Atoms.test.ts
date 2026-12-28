// UI01: query atoms carry the answer with its position, `pendingLocal`,
// `lastSyncedAt` and `provisional`; a command atom returns the commit token,
// and the query atoms of its source in the same registry read after it.
// Over the memory store (`source: "local"`) and over `Api.clientInProcess`.
import { describe, expect, it } from "@effect/vitest"
import { readdirSync, readFileSync } from "node:fs"
import { Effect, Layer, Option, Stream } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import type { AsyncResult } from "effect/reactivity"
import { Actor } from "causalog"
import { EventStoreReader } from "causalog/store"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

import * as AtomPackage from "../index.js"
import { CommandAtom, QueryAtom } from "../index.js"
import { actor, AddNote, NotebookApi, notebookRegistry, Notes, NotesWithText } from "./fixture.js"

/** The memory store (with its sync ports) and the actor commands run as. */
const services = () => Layer.mergeAll(Memory.layer(notebookRegistry), Actor.layer(actor))

/** A store without sync ports: the memory store's reader alone. */
const readerOnly = () =>
	Layer.effect(EventStoreReader, Effect.service(EventStoreReader)).pipe(Layer.provide(Memory.layer(notebookRegistry)))

/**
 * `Api.clientInProcess(NotebookApi)`, recording what each `Notes.watch` was asked to read after (its input's
 * `after`).
 */
const spyClient = () => {
	const inProcess = Api.clientInProcess(NotebookApi)
	const afters: Array<unknown> = []
	const client: typeof inProcess = {
		...inProcess,
		"Notes.watch": (input) => {
			afters.push(input.after)
			return inProcess["Notes.watch"](input)
		},
	}
	return { client, afters }
}

/** A query atom of `Notes`, as these tests read it: the answer and the position it read up to. */
type NotesAtom = Atom.Atom<
	AsyncResult.AsyncResult<{ readonly value: ReadonlyArray<string>; readonly position: string }, unknown>
>

/** A command atom of `AddNote`, as these tests run it: its success carries the commit token. */
type AddNoteAtom = Atom.AtomResultFn<{ readonly text: string }, { readonly position: string }, unknown>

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
	it.effect("the answer carries its position; no sync ports: pendingLocal 0, lastSyncedAt none, not provisional", () =>
		Effect.gen(function* () {
			const registry = AtomRegistry.make()
			const runtime = Atom.runtime(readerOnly())
			const notes = QueryAtom.make(Notes, {}, { source: "local", runtime })
			const unmount = registry.mount(notes)
			const first = yield* until(registry, notes, () => true)
			expect(first.value).toEqual([])
			expect(typeof first.position).toBe("string")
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
			expect(after.position).toBe(success.position)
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
	it.effect("#500: a query atom's answer carries the position it read up to", () =>
		Effect.gen(function* () {
			const local = AtomRegistry.make()
			const notes = QueryAtom.make(Notes, {}, { source: "local", runtime: Atom.runtime(readerOnly()) })
			const unmountLocal = local.mount(notes)
			const first = yield* until(local, notes, () => true)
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
			expect(after.position).toBe(success.position)
			unmount()
			registry.dispose()
		})
	)
})

describe("#506: Atoms.local and Atoms.client", () => {
	it.fails("#506: a query atom is the same atom for equal parameters, from Atoms.local and from Atoms.client", () => {
		const runtime = Atom.runtime(services())
		// @ts-expect-error #506: not built yet
		const local = AtomPackage.Atoms.local(runtime)
		const a = local.query(NotesWithText, { p: "a" })
		expect(local.query(NotesWithText, { p: "a" })).toBe(a)
		expect(local.query(NotesWithText, { p: "b" })).not.toBe(a)

		// @ts-expect-error #506: not built yet
		const client = AtomPackage.Atoms.client(NotebookApi, Api.clientInProcess(NotebookApi), { runtime })
		const empty = client.query(NotesWithText, { p: "" })
		expect(client.query(NotesWithText, { p: "" })).toBe(empty)
		expect(client.query(NotesWithText, { p: "a" })).not.toBe(empty)

		// A query with no parameters: one atom too.
		expect(local.query(Notes, {})).toBe(local.query(Notes, {}))
	})

	it.effect.fails(
		"#506: Atoms.local and Atoms.client run a command, and the query atoms of the same runtime or client read after it",
		() =>
			Effect.gen(function* () {
				// Atoms.local: a command, and the query atoms of the same runtime, from either local object.
				const registry = AtomRegistry.make()
				const runtime = Atom.runtime(services())
				// @ts-expect-error #506: not built yet
				const local = AtomPackage.Atoms.local(runtime)
				// @ts-expect-error #506: not built yet
				const again = AtomPackage.Atoms.local(runtime)
				const notes: NotesAtom = local.query(Notes, {})
				const sameRuntime: NotesAtom = again.query(Notes, {})
				const unmount = registry.mount(notes)
				const unmountAgain = registry.mount(sameRuntime)
				yield* until(registry, notes, () => true)
				yield* until(registry, sameRuntime, () => true)
				const addNote: AddNoteAtom = local.command(AddNote)
				const success = yield* run(registry, addNote, { text: "first" })
				expect(typeof success.position).toBe("string")
				const after = yield* until(registry, notes, (answer) => answer.value.length === 1)
				expect(after.value).toEqual(["first"])
				expect(after.position).toBe(success.position)
				const seen = yield* until(registry, sameRuntime, (answer) => answer.value.length === 1)
				expect(seen.value).toEqual(["first"])
				expect(seen.position).toBe(success.position)
				unmount()
				unmountAgain()
				registry.dispose()

				// Atoms.client: two objects over one client share its token.
				const viaClient = AtomRegistry.make()
				const clientRuntime = Atom.runtime(services())
				const spied = spyClient()
				// @ts-expect-error #506: not built yet
				const writer = AtomPackage.Atoms.client(NotebookApi, spied.client, { runtime: clientRuntime })
				// @ts-expect-error #506: not built yet
				const reader = AtomPackage.Atoms.client(NotebookApi, spied.client, { runtime: clientRuntime })
				const read: NotesAtom = reader.query(Notes, {})
				const unmountRead = viaClient.mount(read)
				yield* until(viaClient, read, () => true)
				const write: AddNoteAtom = writer.command(AddNote)
				const written = yield* run(viaClient, write, { text: "first" })
				const readAfter = yield* until(viaClient, read, (answer) => answer.value.length === 1)
				expect(readAfter.value).toEqual(["first"])
				expect(spied.afters).toEqual([undefined, written.position])
				unmountRead()
				viaClient.dispose()

				// A command of Atoms.local does not make a client's query atoms read after it.
				const mixed = AtomRegistry.make()
				const mixedRuntime = Atom.runtime(services())
				const other = spyClient()
				// @ts-expect-error #506: not built yet
				const remote = AtomPackage.Atoms.client(NotebookApi, other.client, { runtime: mixedRuntime })
				// @ts-expect-error #506: not built yet
				const nearby = AtomPackage.Atoms.local(mixedRuntime)
				const remoteNotes: NotesAtom = remote.query(Notes, {})
				const unmountRemote = mixed.mount(remoteNotes)
				yield* until(mixed, remoteNotes, () => true)
				const addNearby: AddNoteAtom = nearby.command(AddNote)
				yield* run(mixed, addNearby, { text: "first" })
				// The runtime's one store: the live watch sees the note without reading after the token.
				const remoteAfter = yield* until(mixed, remoteNotes, (answer) => answer.value.length === 1)
				expect(remoteAfter.value).toEqual(["first"])
				expect(other.afters).toEqual([undefined])
				unmountRemote()
				mixed.dispose()

				// The package's entry: Atoms, and no longer the two namespaces it replaces.
				const entry = Object.keys(yield* Effect.promise(() => import("../index.js")))
				expect(entry).toContain("Atoms")
				expect(entry).not.toContain("QueryAtom")
				expect(entry).not.toContain("CommandAtom")
			})
	)

	it.effect.fails("#506: a query atom's answer has no lastSyncedAt", () =>
		Effect.gen(function* () {
			// The shipped text of the package, and the guide's offline page, no longer name it.
			const root = new URL("../../../../", import.meta.url)
			const atomSources = readdirSync(new URL("packages/atom/src/", root)).filter(
				(file) => file.endsWith(".ts") && !file.endsWith(".test.ts")
			)
			const shipped = [
				...atomSources.map((file) => `packages/atom/src/${file}`),
				"packages/atom/README.md",
				"packages/atom/package.json",
				"docs-site/guide/offline.md",
			]
			const naming = shipped.filter((path) => readFileSync(new URL(path, root), "utf8").includes("lastSyncedAt"))
			expect(atomSources).toContain("index.ts")
			expect(naming).toEqual([])

			// The answer, from a local query atom over a store without sync ports, and through a client.
			const registry = AtomRegistry.make()
			// @ts-expect-error #506: not built yet
			const local = AtomPackage.Atoms.local(Atom.runtime(readerOnly()))
			// @ts-expect-error #506: not built yet
			const client = AtomPackage.Atoms.client(NotebookApi, Api.clientInProcess(NotebookApi), {
				runtime: Atom.runtime(services()),
			})
			const answers: ReadonlyArray<NotesAtom> = [local.query(Notes, {}), client.query(Notes, {})]
			for (const notes of answers) {
				const unmount = registry.mount(notes)
				const first = yield* until(registry, notes, () => true)
				expect("lastSyncedAt" in first).toBe(false)
				expect(first).toHaveProperty("value")
				expect(first).toHaveProperty("pendingLocal")
				expect(first).toHaveProperty("provisional")
				unmount()
			}
			registry.dispose()
		})
	)
})
