/** The key of an event id's brand. It exists only in types, so no other brand can satisfy it. */
declare const EventIdTypeId: unique symbol

/**
 * The brand an {@link EventId} carries: under a key that exists only in types, each tag the id is of, mapped to
 * the whole of `Tag` (the shape of Effect's own brands), so an id of several tags is not taken for one tag's. An
 * interface, so that a declaration file names it.
 */
export interface EventTagBrand<Tag extends string> {
	readonly [EventIdTypeId]: { readonly [K in Tag]: Tag }
}

/**
 * A content-addressed event id. `EventId` is the id of any event, and `EventId<"BookAdded">` is the id of a
 * `BookAdded` event: it is accepted wherever an `EventId` is, and an `EventId` is refused where it is wanted.
 * An id of one of several tags is a {@link DistributedEventId}. The brand is a type only, so at run time an id
 * is its string. A foreign brand named after a tag (Effect's `S.brand("BookAdded")`) does not satisfy it.
 *
 * Name an id's type through the kit (`const BookId = Id("BookAdded")`, `typeof BookId.Type`), or with
 * `Registry.IdOf<typeof registry, "BookAdded">`, which refuses a tag the registry does not have.
 */
export type EventId<Tag extends string = string> = string & EventTagBrand<Tag>

/**
 * The id of an event of one of the tags `T`, as a union of each tag's id: `EventId<"A">` is accepted where
 * `DistributedEventId<"A" | "B">` is wanted. A union backlink's value has this type.
 */
export type DistributedEventId<T extends string> = T extends string ? EventId<T> : never
