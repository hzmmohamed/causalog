/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for #533 (SY-5): a trusted hub is built one way, `Sync.layerHubTrusted`, and it says its backup-safe
// watermark: options without `backupSafe` do not compile, so no hub declares its head without saying so.
// `SyncServer.make` needs its options too (no hub of no options). The run-time half is `SyncNames.test.ts`.
// Checked by `pnpm typecheck`.

import { BackupSafe, Sync, SyncServer } from "../hub.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

type TrustedOptions = Parameters<typeof Sync.layerHubTrusted>[0]

// The watermark is required: an object without it is not the options, and an optional `backupSafe` fails here.
holds<Equals<{ readonly clockAhead?: false } extends TrustedOptions ? true : false, false>>()
holds<Equals<{} extends TrustedOptions ? true : false, false>>()
holds<Equals<undefined extends TrustedOptions["backupSafe"] ? true : false, false>>()
holds<Equals<Parameters<typeof Sync.layerHubTrusted>["length"], 1>>()

// With it, the trusted hub compiles, with or without a clock check.
export const trusted = Sync.layerHubTrusted({ backupSafe: BackupSafe.atHead })
export const unclocked = Sync.layerHubTrusted({ backupSafe: BackupSafe.behind({ events: 10 }), clockAhead: false })

// @ts-expect-error #533: a trusted hub's options name its backup-safe watermark
export const silent = Sync.layerHubTrusted({})
// @ts-expect-error #533: a trusted hub's options name its backup-safe watermark
export const clockOnly = Sync.layerHubTrusted({ clockAhead: false })
// @ts-expect-error #533: a trusted hub takes its options
export const bare = Sync.layerHubTrusted()

// It gives what `Sync.layerHub` gives: the handlers and the `SyncServer` behind them, over the hub's store.
holds<Equals<ReturnType<typeof Sync.layerHubTrusted>, ReturnType<typeof Sync.layerHub>>>()

// `SyncServer.make` takes its options: a server of no options does not compile.
holds<Equals<Parameters<typeof SyncServer.make>["length"], 1>>()
// @ts-expect-error #533: SyncServer.make takes its options
export const unconfigured = SyncServer.make()
export const configured = SyncServer.make({ backupSafe: BackupSafe.atHead })
