/**
 * History rewrites, first half (RW02, `docs/architecture/evolution.md` §5):
 * `Rewrite.plan` rewrites the changed events and every descendant, parents
 * first, with an id map; `Rewrite.apply` writes them to an empty copy;
 * `Rewrite.verify` re-hashes the copy and checks the query law.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { hashEvent } from "../EventHash.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"
import * as Rewrite from "../Rewrite.js"

const registry = Registry.define({
	Notes: {
		ProjectOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
		AuthorJoined: { payload: { name: S.String }, oneFactPer: ["name"] },
		NoteWritten: {
			payload: { text: S.String },
			backlinks: { project: "ProjectOpened", by: Registry.optional("AuthorJoined") },
			oneFactPer: ["text"],
		},
		NoteCommented: { payload: { text: S.String }, backlinks: { note: "NoteWritten" }, oneFactPer: ["text"] },
	},
})

const { Query, Filter, Id } = Model.kit(registry)

/** How many notes a project has: reads no `by`. */
const NoteCount = Query.make("NoteCount", {
	description: "How many notes a project has.",
	params: { project: Id("ProjectOpened") },
	sources: ({ project }) => Filter.tag("NoteWritten").tracesTo(project, { via: "project" }),
	fold: (f) => f.count(),
})

/** A project's notes by id: ids change, and the law maps them. */
const NoteIds = Query.make("NoteIds", {
	description: "A project's notes, by id.",
	params: { project: Id("ProjectOpened") },
	sources: ({ project }) => Filter.tag("NoteWritten").tracesTo(project, { via: "project" }),
	fold: (f) => f.reduce<ReadonlyArray<string>>([], (ids, event) => [...ids, event.id].sort()),
})

/** The comments on one note, as text: its parameter is an id the rewrite changes. */
const CommentsOn = Query.make("CommentsOn", {
	description: "The comments on a note.",
	params: { note: Id("NoteWritten") },
	sources: ({ note }) => Filter.tag("NoteCommented").tracesTo(note, { via: "note" }),
	fold: (f) => f.reduce<ReadonlyArray<string>>([], (texts, event) => [...texts, event.payload.text]),
})

/** How many notes an author wrote: reads the backlink the rewrite drops. */
const NotesBy = Query.make("NotesBy", {
	description: "How many notes an author wrote.",
	params: { author: Id("AuthorJoined") },
	sources: ({ author }) => Filter.tag("NoteWritten").tracesTo(author, { via: "by" }),
	fold: (f) => f.count(),
})

/** Drops `by` from every note that has it: a mid-history tag. */
const dropAuthor = Rewrite.transform("DropNoteAuthor", {
	registry,
	tags: ["NoteWritten"],
	map: (event) => {
		if (event.backlinks.by === undefined) return undefined
		const { by: _, ...rest } = event.backlinks
		return { backlinks: rest }
	},
})

/** A fresh memory store, as the context its layer builds. */
const memory = Effect.map(Layer.build(Memory.layer(registry)), (context) => context)

/** A project, an author, a note by the author with a comment, a note by nobody with a comment. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(registry)
			.add("project", { tag: "ProjectOpened", payload: { name: "Bridge" }, backlinks: {} })
			.add("author", { tag: "AuthorJoined", payload: { name: "Ada" }, backlinks: {} })
			.add("n1", (ctx) => ({
				tag: "NoteWritten",
				payload: { text: "cables" },
				backlinks: { project: ctx.refs.project, by: ctx.refs.author },
			}))
			.add("c1", (ctx) => ({ tag: "NoteCommented", payload: { text: "agreed" }, backlinks: { note: ctx.refs.n1 } }))
			.add("n2", (ctx) => ({ tag: "NoteWritten", payload: { text: "piers" }, backlinks: { project: ctx.refs.project } }))
			.add("c2", (ctx) => ({ tag: "NoteCommented", payload: { text: "later" }, backlinks: { note: ctx.refs.n2 } }))
	)
	return ids
})

const setup = Effect.gen(function* () {
	const original = yield* memory
	const ids = yield* Effect.provide(seed, original)
	return { original, ids }
})

describe("Rewrite (RW02, first half)", () => {
	it.effect("rewrites a changed mid-history event and its descendants, and nothing else", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { original, ids } = yield* setup
				const plan = yield* Rewrite.plan(original, dropAuthor)

				expect(plan.events).toHaveLength(6)
				expect(plan.changed).toBe(1)
				expect([...plan.aliases.keys()].sort()).toEqual([ids.n1, ids.c1].sort())
				for (const kept of [ids.project, ids.author, ids.n2, ids.c2]) expect(plan.aliases.has(kept)).toBe(false)

				const newNote = plan.aliases.get(ids.n1)!
				const note = plan.events.find((event) => event.id === newNote)!
				expect(note.backlinks).toEqual({ project: ids.project })
				// The comment's own content is untouched; its backlink names the note's new id.
				const comment = plan.events.find((event) => event.id === plan.aliases.get(ids.c1))!
				expect(comment.payload).toEqual({ text: "agreed" })
				expect(comment.backlinks).toEqual({ note: newNote })

				// Parents first, and every new event re-hashes.
				const at = new Map(plan.events.map((event, i) => [event.id as string, i]))
				for (const [i, event] of plan.events.entries()) {
					for (const parent of Object.values(event.backlinks)) expect(at.get(parent)!).toBeLessThan(i)
					expect(hashEvent(event)).toBe(event.id)
				}
			})
		))

	it.effect("is deterministic: planning twice gives the same events and ids", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { original } = yield* setup
				const a = yield* Rewrite.plan(original, dropAuthor)
				const b = yield* Rewrite.plan(original, dropAuthor)
				expect(b.events.map((event) => event.id)).toEqual(a.events.map((event) => event.id))
				expect([...b.aliases]).toEqual([...a.aliases])
			})
		))

	it.effect("applies to an empty copy, which verifies for queries that do not read the dropped backlink", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { original, ids } = yield* setup
				const plan = yield* Rewrite.plan(original, dropAuthor)
				const copy = yield* memory
				expect(yield* Rewrite.apply(plan, copy)).toBe(6)

				const report = yield* Rewrite.verify(original, copy, plan, {
					queries: [
						Rewrite.check(NoteCount, [{ project: ids.project }]),
						Rewrite.check(NoteIds, [{ project: ids.project }]),
						Rewrite.check(CommentsOn, [{ note: ids.n1 }, { note: ids.n2 }]),
					],
				})
				expect(report).toEqual({
					events: 6,
					aliases: 2,
					queries: [
						{ query: "NoteCount", runs: 1 },
						{ query: "NoteIds", runs: 1 },
						{ query: "CommentsOn", runs: 2 },
					],
				})
			})
		))

	it.effect("names the query that reads the changed backlink", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { original, ids } = yield* setup
				const plan = yield* Rewrite.plan(original, dropAuthor)
				const copy = yield* memory
				yield* Rewrite.apply(plan, copy)
				const error = yield* Effect.flip(
					Rewrite.verify(original, copy, plan, {
						queries: [
							Rewrite.check(NoteCount, [{ project: ids.project }]),
							Rewrite.check(NotesBy, [{ author: ids.author }]),
						],
					})
				)
				expect(error._tag).toBe("RewriteAnswerChanged")
				expect(error).toMatchObject({ query: "NotesBy", original: "1", rewritten: "0" })
			})
		))

	it.effect("refuses a target that already holds events", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { original } = yield* setup
				const plan = yield* Rewrite.plan(original, dropAuthor)
				const error = yield* Effect.flip(Rewrite.apply(plan, original))
				expect(error._tag).toBe("RewriteTargetNotEmpty")
			})
		))

	it.effect("reports a copy that is not the plan's history", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { original } = yield* setup
				const plan = yield* Rewrite.plan(original, dropAuthor)
				// The original is not the rewritten history: it holds the old note.
				const error = yield* Effect.flip(Rewrite.verify(original, original, plan, { queries: [] }))
				expect(error).toMatchObject({ _tag: "RewriteEventsMismatched", reason: "unexpected" })
			})
		))

	describe("derived salts (docs/spec/event-id.md §4.1)", () => {
		const salted = Rewrite.transform("SaltProjectNames", {
			registry,
			tags: ["ProjectOpened"],
			map: (event, context) => ({ payload: { name: `${event.payload.name}#${Array.from(context.salt("/name")).join(".")}` } }),
		})

		it.effect("come from the rewrite key: the same key gives the same ids, another key other ids", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { original, ids } = yield* setup
					const key = new Uint8Array(32).fill(7)
					const a = yield* Rewrite.plan(original, salted, { rewriteKey: key })
					const b = yield* Rewrite.plan(original, salted, { rewriteKey: new Uint8Array(32).fill(7) })
					const c = yield* Rewrite.plan(original, salted, { rewriteKey: new Uint8Array(32).fill(8) })
					expect(b.aliases.get(ids.project)).toBe(a.aliases.get(ids.project))
					expect(c.aliases.get(ids.project)).not.toBe(a.aliases.get(ids.project))
					// The project's whole lineage moves: two notes and two comments.
					expect(a.aliases.size).toBe(5)
					expect(a.changed).toBe(1)
				})
			))

		it.effect("without a rewrite key, a transform that asks for one fails", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { original, ids } = yield* setup
					const error = yield* Effect.flip(Rewrite.plan(original, salted))
					expect(error).toMatchObject({ _tag: "RewriteTransformInvalid", transform: "SaltProjectNames", eventId: ids.project })
					expect(String((error as { detail?: string }).detail)).toContain("rewriteKey")
				})
			))
	})
})
