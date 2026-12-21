/**
 * What the suite and the laws take from the core beyond its root entry, in one place.
 * Every line is either an export of a core entry (`causalog`, `causalog/store`,
 * `causalog/sync-ports`, or the store kit `causalog/internal`, which is not public API)
 * or a copy owned here:
 *
 * - the sync ports' service keys and `EventNotFoundInRemoteError`, re-exported from `causalog/sync-ports`
 *   (`syncPorts.ts`), not copied;
 * - the core's test fixtures the suite shares (`fixtures.ts`) and the library registry (`../library/`).
 *
 * The in-memory projector the local-only case used is gone from the suite: the case reads the events instead.
 * Nothing here is exported by the package's entries.
 */
import type { Rule } from "causalog"


export {
	decodePosition,
	deprecationOf,
	encodePosition,
	eventIdFields,
	isCanonicalValue,
	paramsFor,
	resolveChain,
	sequenceRange,
	toWireEventId,
} from "causalog/internal"
export { Footprint } from "causalog/store"
export type { FoldKind, ResolvedEvent } from "causalog/internal"
export type { FetchEventResponse } from "causalog/sync-ports"
export type { ParamsOf } from "causalog"

export type AnyRule = Rule.AnyRule
export type Kind = Rule.Kind
export type UnderMerge = Rule.UnderMerge

export { EventNotFoundInRemoteError, Hub, hubFetching, SyncInbox, SyncQueue, SyncStatus, SyncWatermark } from "./syncPorts.js"
export { pendingIds, stored, storedFormOf } from "./fixtures.js"
export { BOOK, libraryRegistry, MARY, seedLibrary } from "../libraryRegistry.js"
export type { LibraryRegistry } from "../libraryRegistry.js"
