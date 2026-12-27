/**
 * `@causalog/sync`: the sync wire protocol (`docs/spec/sync-protocol.md`), the
 * `Hub` client a device talks to its hub through, and the sync ports an
 * application names, re-exported from `causalog/sync-ports` (the same objects):
 * the `Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus` and `SyncWatermark` a store
 * implements, the hub's `DeviceLedger` and `QuarantineStore`, and the errors a
 * hub answers with, so an application catches a hub's refusal by the class it
 * imports from here. The rest of the ports' types (the wire schemas, the
 * replies) are `causalog/sync-ports`'. The hub that serves the protocol is
 * `@causalog/sync/hub`; the device side that pushes and replicates is
 * `@causalog/sync/device`.
 *
 * @module
 */
export {
	AuthoringClassRefused,
	AuthorMismatched,
	BatchTooLarge,
	ChainMalformed,
	ChainRefused,
	ChainTooLarge,
	DependencyPending,
	DependencyRefused,
	DeprecatedEventSubmitted,
	DeviceLedger,
	FetchFilterMissing,
	Hub,
	HubUnreachable,
	ProtocolTooNew,
	ProtocolTooOld,
	QuarantineStore,
	SyncAuthDenied,
	SyncInbox,
	SyncQueue,
	SyncStatus,
	SyncWatermark,
} from "causalog/sync-ports"
export type {
	EventChain,
	HandshakeRequest,
	HubService,
	LocalTagStats,
	QuarantinedEvent,
	StreamSeed,
} from "causalog/sync-ports"
export { ReplicatedEventRejected } from "./device/Replicator.js"
export * as SyncProtocol from "./protocol/SyncProtocol.js"
export * as SyncRpc from "./protocol/SyncRpc.js"
export * as SyncRpcMiddleware from "./protocol/SyncRpcMiddleware.js"
export * as WireChain from "./protocol/WireChain.js"
export * as HubClient from "./protocol/HubClient.js"
