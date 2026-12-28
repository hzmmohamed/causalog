/**
 * A notebook: notes with a text, the `AddNote` command, the `Notes` query and the `NotesWithText` query of one
 * parameter, exposed by `NotebookApi`.
 */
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

/** How many notes have the text `p`: a query of one string parameter. */
export const NotesWithText = Query.make("NotesWithText", {
	description: "How many notes have the given text.",
	params: { p: S.String },
	sources: ({ p }) => Filter.tag("NoteAdded").where({ text: p }),
	fold: (f) => f.count(),
})

export const notebook = Model.make("Notebook", {
	events: notebookRegistry,
	commands: [AddNote],
	queries: [Notes, NotesWithText],
})

export const NotebookApi = Api.make(notebook, { expose: { commands: [AddNote], queries: [Notes, NotesWithText] } })

/** The actor the tests run commands as. */
export const actor = Actor.test()
