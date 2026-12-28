/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for #532 (G4g, RG-12, RG-13): one id type, `EventId<Tag>`, branded for event ids. A tagged id is an
// `EventId`; an untagged one, another tag's, a plain string and a foreign brand named after the tag are refused
// where a book's id is wanted; `Registry.IdOf` refuses a tag its registry does not have; a union backlink takes
// either member's id; `Id(tag).parse` is typed by the tag. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"
import { expectTypeOf } from "vitest"

import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { OpenLoans } from "../../examples/library/commands-lending.js"
import { Id as ShippingId, shipping } from "./fluentFixture.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { Effect } from "effect"
import type { StoredEventSingle } from "../Event.js"
import type { AppendResult } from "../EventStore.js"
import type { EventId, Registry } from "../index.js"
import type { InputInvalid } from "../InputInvalid.js"

const { Id } = Model.kit(libraryRegistry)

const BookId = Id("BookAdded")
type BookId = typeof BookId.Type
const MemberId = Id("MemberRegistered")
type MemberId = typeof MemberId.Type

declare const book: BookId
declare const member: MemberId
declare const anyEvent: EventId

const takesAnyId = (id: EventId): EventId => id
const takesBook = (id: BookId): BookId => id

// A tagged id is accepted where an id of any event is.
takesAnyId(book)
takesAnyId(member)

// An id of any event is refused where a book's is wanted.
// @ts-expect-error the untagged id names no tag
takesBook(anyEvent)

// Another tag's id is refused.
// @ts-expect-error a member's id is not a book's
takesBook(member)

// A plain string is refused: an id comes from a command's result or from `BookId.parse`.
// @ts-expect-error a string is not an id
takesBook("bnotabook")

// A foreign brand named after the tag is refused: the brand is an event id's, not Effect's `Brand<"BookAdded">`.
const Foreign = S.String.pipe(S.brand("BookAdded"))
declare const mine: typeof Foreign.Type
// @ts-expect-error a foreign `S.brand("BookAdded")` is not a book's id
takesBook(mine)
// @ts-expect-error nor where a query takes a book's id
Queries.run(OpenLoans, { book: mine })
Queries.run(OpenLoans, { book })

// An id typed as several tags (an append result's ids) is refused where one tag's id is wanted.
declare const appended: AppendResult<typeof libraryRegistry>
// @ts-expect-error an id of any of the library's tags is not a book's
takesBook(appended.all[0]!)
declare const anyOf: EventId<"BookAdded" | "MemberRegistered">
// @ts-expect-error nor is one of a book or a member
takesBook(anyOf)
takesAnyId(appended.all[0]!)

// `Registry.IdOf` is constrained by the registry: a misspelt tag does not compile.
// @ts-expect-error "BookAded" is not a tag of the library
expectTypeOf<Registry.IdOf<typeof libraryRegistry, "BookAded">>()

// The kit's id type, `Registry.IdOf` and `EventId<Tag>` are one type.
expectTypeOf<BookId>().toEqualTypeOf<Registry.IdOf<typeof libraryRegistry, "BookAdded">>()
expectTypeOf<BookId>().toEqualTypeOf<EventId<"BookAdded">>()
expectTypeOf<MemberId>().toEqualTypeOf<EventId<"MemberRegistered">>()

// A union backlink takes an id of either member, and refuses another tag's.
type Subject = StoredEventSingle<typeof shipping, "NoteAdded">["backlinks"]["subject"]
const PackageId = ShippingId("PackageRegistered")
const DepotId = ShippingId("DepotOpened")
const ScanId = ShippingId("PackageScanned")
declare const pkg: typeof PackageId.Type
declare const depot: typeof DepotId.Type
declare const scan: typeof ScanId.Type
const takesSubject = (subject: Subject): Subject => subject
takesSubject(pkg)
takesSubject(depot)
// @ts-expect-error a scan is not a note's subject
takesSubject(scan)

// `parse` takes any value and is typed by the tag; `parseSync` returns the id.
expectTypeOf(BookId.parse).parameter(0).toEqualTypeOf<unknown>()
expectTypeOf(BookId.parse).returns.toEqualTypeOf<Effect.Effect<EventId<"BookAdded">, InputInvalid>>()
expectTypeOf(BookId.parseSync).parameter(0).toEqualTypeOf<unknown>()
expectTypeOf(BookId.parseSync).returns.toEqualTypeOf<EventId<"BookAdded">>()
expectTypeOf(MemberId.parse).returns.toEqualTypeOf<Effect.Effect<EventId<"MemberRegistered">, InputInvalid>>()
