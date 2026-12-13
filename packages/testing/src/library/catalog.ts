/**
 * The Catalog domain: the books the library holds and the people who may
 * borrow them. Its tags are roots: it links nothing outside itself.
 *
 * One file per domain is described in `docs/guides/registry-by-domain.md`.
 */
// A copy of packages/causalog/examples/library/catalog.ts, owned here so the published package reaches the
// core by its package name only (T47); keep the two in step.
import { Schema as S } from "effect"

// A domain's block: its events by tag, `as const` so `Registry.define` (in
// `./registry.js`) checks it with every other domain's. No tag has an actor
// backlink, so each says what makes two recordings one fact (`oneFactPer`,
// docs/spec/event-id.md §5): a book by its ISBN, a member by name. The library's devices record every
// event, so each tag is of authoring class "device": a hub admits it from a device (I05).
export const catalog = {
	BookAdded: {
		payload: { title: S.String, isbn: S.String },
		oneFactPer: ["isbn"],
		authoring: "device",
	},
	MemberRegistered: {
		payload: { name: S.String },
		oneFactPer: ["name"],
		authoring: "device",
	},
} as const
