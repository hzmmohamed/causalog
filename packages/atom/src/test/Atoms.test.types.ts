// AT-3 at the type level: an atom's client must hold what the atom calls. A client of an `Api` holds only what
// that `Api` exposes, so a query or command atom over one that does not expose it does not compile.
import { Atom } from "effect/reactivity"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

import { CommandAtom, QueryAtom } from "../index.js"
import { AddNote, notebook, notebookRegistry, NotebookApi, Notes } from "./fixture.js"

/** An Api exposing the query and not the command, and one exposing the command and not the query. */
const QueryOnlyApi = Api.make(notebook, { expose: { queries: [Notes] } })
const CommandOnlyApi = Api.make(notebook, { expose: { commands: [AddNote] } })

const runtime = Atom.runtime(Memory.layer(notebookRegistry))

// Over a client of an Api that exposes them: fine.
QueryAtom.make(Notes, {}, { source: Api.clientInProcess(NotebookApi), runtime })
CommandAtom.make(AddNote, { source: Api.clientInProcess(NotebookApi), runtime })
QueryAtom.make(Notes, {}, { source: Api.clientInProcess(QueryOnlyApi), runtime })
CommandAtom.make(AddNote, { source: Api.clientInProcess(CommandOnlyApi), runtime })

// Over a client of an Api that does not expose them: a type error.
// @ts-expect-error -- CommandOnlyApi does not expose Notes, so its client has no `Notes.watch`
QueryAtom.make(Notes, {}, { source: Api.clientInProcess(CommandOnlyApi), runtime })
// @ts-expect-error -- QueryOnlyApi does not expose AddNote
CommandAtom.make(AddNote, { source: Api.clientInProcess(QueryOnlyApi), runtime })

// The same over HTTP: `Api.Client<A>` has no procedure `A` does not expose.
declare const queryOnly: Api.Client<typeof QueryOnlyApi>
declare const commandOnly: Api.Client<typeof CommandOnlyApi>
// @ts-expect-error -- CommandOnlyApi does not expose Notes
QueryAtom.make(Notes, {}, { source: commandOnly, runtime })
// @ts-expect-error -- QueryOnlyApi does not expose AddNote
CommandAtom.make(AddNote, { source: queryOnly, runtime })
