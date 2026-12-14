/**
 * Two builds of one small registry for the evolution law across replicas (EV03), shared with the store
 * packages' tests by relative path (not exported):
 *
 * - `before` (revision n, the device's): members, books, loans and notes.
 * - `after` (n + 1, the hub's): `BookAdded` gains `year` (payload revision 1), `ReviewWritten` is a new tag
 *   (backlinking a book), and `NoteWritten` is deprecated.
 *
 * Every tag is `oneFactPer: "occurrence"`, so the two sides' histories never name one fact twice. The tags of
 * `before` are `authoring: "device"` (the hub admits them from a device); `ReviewWritten` is the hub's own.
 */
import { Schema as S } from "effect"
import { Registry } from "causalog"

const library = {
	MemberRegistered: { payload: { name: S.String }, oneFactPer: "occurrence", authoring: "device" },
	BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: "occurrence", authoring: "device" },
	BookLoaned: { payload: {}, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: "occurrence", authoring: "device" },
	NoteWritten: { payload: { text: S.String }, oneFactPer: "occurrence", authoring: "device" },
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
