/** A notebook: notes with a text, the `AddNote` command and the `Notes` query, exposed by `NotebookApi`. */
import { Schema as S } from "effect"
import { Actor, Model, Registry } from "causalog"
import { Api } from "@causalog/api"

export const notebookRegistry = Registry.define({
	Test: {
		NoteAdded: { payload: { text: S.String }, oneFactPer: [] },
	},
})

const { Command, Query, Filter } = Model.kit(notebookRegistry)

export const AddNote = Command.make("AddNote", {
	description: "Add a note.",
	offline: true,
	input: { text: S.String },
	emits: ["NoteAdded"],
	handle: (input, chain) => chain.add("note", { tag: "NoteAdded", payload: { text: input.text }, backlinks: {} }),
})

export const Notes = Query.make("Notes", {
	description: "Every note's text, in the order they were added.",
	params: {},
	sources: () => Filter.tag("NoteAdded"),
	fold: (f) => f.list((event) => event.payload.text),
})

export const notebook = Model.make("Notebook", {
	events: notebookRegistry,
	commands: [AddNote],
	queries: [Notes],
})

export const NotebookApi = Api.make(notebook, { expose: { commands: [AddNote], queries: [Notes] } })

/** The actor the tests run commands as. */
export const actor = Actor.test()
