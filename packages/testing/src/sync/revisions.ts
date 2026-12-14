/**
 * Two builds of one small registry for the evolution law across replicas (EV03), shared with the store
 * packages' tests by relative path (not exported):
 *
 * - `before` (revision n, the device's): members, books, loans and notes.
 * - `after` (n + 1, the hub's): `BookAdded` gains `year` (payload revision 1), `ReviewWritten` is a new tag
 *   (backlinking a book), and `NoteWritten` is deprecated.
 *
 * Every tag is `oneFactPer: "occurrence"`, so the two sides' histories never name one fact twice.
 */
import { Schema as S } from "effect"
import { Registry } from "causalog"

const library = {
	MemberRegistered: { payload: { name: S.String }, oneFactPer: "occurrence" },
	BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: "occurrence" },
	BookLoaned: { payload: {}, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: "occurrence" },
	NoteWritten: { payload: { text: S.String }, oneFactPer: "occurrence" },
} as const

export const before = Registry.define({ Library: library })

export const after = Registry.define({
	Library: {
		...library,
		ReviewWritten: { payload: { stars: S.Number }, backlinks: { book: "BookAdded" }, oneFactPer: "occurrence" },
	},
})
	.revisePayload("BookAdded", {
		payload: S.Struct({ title: S.String, isbn: S.String, year: S.Number }),
		upcast: (old) => ({ ...old, year: 0 }),
	})
	.deprecate("NoteWritten", { reason: "notes moved to reviews", supersededBy: ["ReviewWritten"] })
