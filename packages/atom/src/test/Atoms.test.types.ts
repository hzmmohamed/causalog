// AT-1 and AT-3 at the type level: the atoms of a client hold only what the client calls. A client of an `Api`
// holds only what that `Api` exposes, so a query or command atom over one that does not expose it does not compile.
// The atoms of a runtime need the services they run with.
import { expectTypeOf } from "vitest"
import { Atom } from "effect/reactivity"
import type { AsyncResult } from "effect/reactivity"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

import { Atoms } from "../index.js"
// @ts-expect-error -- the root no longer has QueryAtom: Atoms.local(runtime).query and Atoms.client(api, client).query
import type { QueryAtom } from "../index.js"
import { AddNote, notebook, notebookRegistry, NotebookApi, Notes, NotesWithText } from "./fixture.js"

/** An Api exposing the query and not the command, and one exposing the command and not the query. */
const QueryOnlyApi = Api.make(notebook, { expose: { queries: [Notes] } })
const CommandOnlyApi = Api.make(notebook, { expose: { commands: [AddNote] } })

const runtime = Atom.runtime(Memory.layer(notebookRegistry))

// Over a client of an Api that exposes them: fine.
Atoms.client(NotebookApi, Api.clientInProcess(NotebookApi), { runtime }).query(Notes, {})
Atoms.client(NotebookApi, Api.clientInProcess(NotebookApi), { runtime }).command(AddNote)
Atoms.client(QueryOnlyApi, Api.clientInProcess(QueryOnlyApi), { runtime }).query(Notes, {})
Atoms.client(CommandOnlyApi, Api.clientInProcess(CommandOnlyApi), { runtime }).command(AddNote)

// Over a client of an Api that does not expose them: a type error.
// @ts-expect-error -- CommandOnlyApi does not expose Notes, so its client has no `Notes.watch`
Atoms.client(CommandOnlyApi, Api.clientInProcess(CommandOnlyApi), { runtime }).query(Notes, {})
// @ts-expect-error -- QueryOnlyApi does not expose AddNote
Atoms.client(QueryOnlyApi, Api.clientInProcess(QueryOnlyApi), { runtime }).command(AddNote)
// B-3's bound: the client must hold the procedure, whatever the Api given beside it exposes.
// @ts-expect-error -- the client of CommandOnlyApi has no `Notes.watch`
Atoms.client(NotebookApi, Api.clientInProcess(CommandOnlyApi), { runtime }).query(Notes, {})
// @ts-expect-error -- the client of QueryOnlyApi has no AddNote
Atoms.client(NotebookApi, Api.clientInProcess(QueryOnlyApi), { runtime }).command(AddNote)

// An in-process client needs services, so its runtime is required.
// @ts-expect-error -- Api.clientInProcess's calls need the store: a runtime must provide it
Atoms.client(NotebookApi, Api.clientInProcess(NotebookApi))

// The same over HTTP: `Api.Client<A>` has no procedure `A` does not expose, and needs no runtime.
declare const queryOnly: Api.Client<typeof QueryOnlyApi>
declare const commandOnly: Api.Client<typeof CommandOnlyApi>
Atoms.client(QueryOnlyApi, queryOnly).query(Notes, {})
Atoms.client(CommandOnlyApi, commandOnly).command(AddNote)
// @ts-expect-error -- CommandOnlyApi does not expose Notes
Atoms.client(CommandOnlyApi, commandOnly).query(Notes, {})
// @ts-expect-error -- QueryOnlyApi does not expose AddNote
Atoms.client(QueryOnlyApi, queryOnly).command(AddNote)

// A query atom's parameters are the query's, and its value carries the answer, with no lastSyncedAt.
const local = Atoms.local(runtime)
// @ts-expect-error -- NotesWithText's parameter `p` is a string
local.query(NotesWithText, { p: 1 })
const notes = local.query(Notes, {})
type NotesValue = typeof notes extends Atom.Atom<AsyncResult.AsyncResult<infer A, any>> ? A : never
expectTypeOf<NotesValue["value"]>().toEqualTypeOf<ReadonlyArray<string>>()
expectTypeOf<keyof NotesValue>().toEqualTypeOf<"value" | "position" | "pendingLocal" | "provisional">()

// A local command atom needs the `Actor`: a runtime of the store alone cannot run one.
// @ts-expect-error -- the runtime provides no Actor
local.command(AddNote)

// The import above, read: the root's `QueryAtom` is gone.
export type Gone = QueryAtom
