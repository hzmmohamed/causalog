/**
 * Schemas that read the store: an event id that must name a stored event of a
 * given tag, and the same id decoded to that event. Both need
 * `EventStoreReader` in context; the registry itself reads nothing.
 *
 * In both: a missing id is "not found"; the wrong tag says which tag the event
 * has; a storage failure or a defect is never reported as either — it stays a
 * defect of the decode, carrying the store's error (a schema decode can only
 * fail with a `SchemaIssue`, which has no place for one).
 */
import { Effect, SchemaAST, SchemaGetter, SchemaIssue, Schema as S, type Brand } from "effect"

import { EventIdString } from "./EventHash.js"
import { EventStoreReader } from "./EventStore.js"

import type { AnyRegistry } from "./EventRegistry.js"
import type { EventId } from "./GraphNode.js"
import type { StoredEventSingle } from "./Event.js"

/** The stored event `id`, or `undefined` when there is none; storage failures die. */
const lookUp = (id: string) =>
	Effect.flatMap(EventStoreReader, (store) => store.getById(id)).pipe(
		Effect.catchTag("EventNotFound", () => Effect.succeed(undefined)),
		Effect.orDie
	)

/**
 * An event id of an event tagged `tag` that exists in the store: what a
 * kit's `Id.existing(tag)` returns (`Model.ts`), the only way to reach it.
 *
 * Event ids are content-addressed (multibase base32). This builds on the
 * unbranded `EventIdString`, so the output carries a single tag brand
 * (`EventId<Tag>`). Where no store check is wanted (display types,
 * machine state), use the kit's `Id(tag)` instead.
 *
 * @example
 * ```typescript
 * const input = { projectId: Id.existing("ProjectCreated") }
 * ```
 */
export const existingId = <Reg extends AnyRegistry, Tag extends keyof Reg["events"] & string>(
	_registry: Reg,
	tag: Tag
) => existingIdOf<Tag>([tag])

/**
 * An event id that must name a stored event of one of `tags`: {@link existingId}
 * for one tag, and for a union backlink's members (`Command.record`'s input).
 * Its identifier names the tags joined by " | ".
 */
export const existingIdOf = <Tag extends string>(
	tags: ReadonlyArray<Tag>
): S.Codec<EventId<Tag>, string, EventStoreReader> => {
	const named = tags.join(" | ")
	return EventIdString.pipe(
		// v4 checks the brand key is a single literal; a generic `Tag` cannot prove it.
		S.brand<Tag>(named as never),
		S.decode({
			encode: SchemaGetter.passthrough(),
			decode: SchemaGetter.checkEffect((id: string & Brand.Brand<Tag>) =>
				lookUp(id).pipe(
					Effect.map((node) =>
						node === undefined
							? `Referenced ${named} ID ${id} does not exist in the Event Store`
							: (tags as ReadonlyArray<string>).includes(node.tag)
								? true
								: `Event ${id} has tag ${node.tag}, expected ${tags.length === 1 ? named : `one of ${named}`}`
					),
					Effect.withSpan("StoreSchemas.eventId", {
						attributes: { "event.tag": named, "event.id": id },
					})
				)
			),
		}),
		S.annotate({
			message: `Referenced ${named} ID does not exist in the Event Store`,
			identifier: `ExistsInStore(${named})`,
		})
	) as unknown as S.Codec<EventId<Tag>, string, EventStoreReader>
}

const ID_FIELD = /^ExistsInStore\((.+)\)$/

/**
 * The fields of a struct schema built with {@link existingId} (`Id.existing`), each with
 * the tag it names (a union's first member: an id of it is a valid value), in field order (found by the schema's identifier). Read by
 * the command explorer and by footprint probing to fill such fields from the
 * store. Not part of the root's surface.
 */
export const eventIdFields = (schema: S.Top): ReadonlyArray<readonly [field: string, tag: string]> =>
	Object.entries((schema as { readonly fields?: Readonly<Record<string, S.Top>> }).fields ?? {}).flatMap(
		([key, field]) => {
			const identifier = SchemaAST.resolve(field.ast)?.identifier
			const match = typeof identifier === "string" ? ID_FIELD.exec(identifier) : null
			return match === null ? [] : [[key, match[1]!.split(" | ")[0]!] as const]
		}
	)

/**
 * An event id decoded to the stored event it names, which must be tagged
 * `tag`. Encodes back to the id.
 */
export const liveEventNodeSchema = <Reg extends AnyRegistry, Tag extends keyof Reg["events"] & string>(
	_registry: Reg,
	tag: Tag
) => {
	// A placeholder codec that carries the target `Type` for `decodeTo` below;
	// its guard never runs — `decode` replaces it with the store lookup.
	const node = S.declare((_u: unknown): _u is StoredEventSingle<Reg, Tag> => true)
	return EventIdString.pipe(
		S.decodeTo<typeof node, typeof EventIdString, EventStoreReader, never>(node, {
			decode: SchemaGetter.transformEffect((id: string) =>
				lookUp(id).pipe(
					Effect.flatMap((eventNode) =>
						eventNode === undefined
							? Effect.fail(
									new SchemaIssue.InvalidValue(
										{ message: `Event with ID ${id} not found in Event Store` },
										id
									)
								)
							: eventNode.tag !== tag
								? Effect.fail(
										new SchemaIssue.InvalidValue(
											{ message: `Event ${id} has tag ${eventNode.tag}, expected ${tag}` },
											id
										)
									)
								: Effect.succeed(eventNode as StoredEventSingle<Reg, Tag>)
					),
					Effect.withSpan("StoreSchemas.liveEventNode", {
						attributes: { "event.tag": tag, "event.id": id },
					})
				)
			),
			// node.id is a tag-branded EventId; the from-type is the
			// multibase EventId string. Same underlying string.
			encode: SchemaGetter.transform((node: StoredEventSingle<Reg, Tag>) => node.id as string),
		}),
		S.annotate({
			message: `Failed to load ${tag} event node from Event Store`,
			identifier: `StoredEvent(${tag})`,
		})
	)
}
