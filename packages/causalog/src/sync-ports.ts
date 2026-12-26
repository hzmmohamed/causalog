/**
 * `causalog/sync-ports`: the ports a store implements for sync and a device or hub talks through. The `Hub` a
 * device reaches its hub by, the sync queue, inbox, status and watermark a store keeps, the hub's device ledger
 * and quarantine, the errors a hub answers with (`SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`,
 * `HubUnreachable`, `AuthoringClassRefused`, `AuthorMismatched`, `ChainRefused`, `ChainTooLarge`, …), and the types their
 * signatures name (`HandshakeRequest`, `EventChain`, `StreamSeed`, `HubService`, `QuarantinedEvent`,
 * `LocalTagStats`, …).
 *
 * `@causalog/sync` re-exports this entry, so an application catches a hub's refusal by the class it imports from
 * there; a store package imports it from here. Either way it is the same object.
 *
 * @module
 */
export * from "./SyncPorts.js"
export type { EventChain, PersistedEvent } from "./EventChain.js"
