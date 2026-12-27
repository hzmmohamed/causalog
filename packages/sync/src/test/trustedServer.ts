/**
 * The tests' trusted `SyncServer`: it admits by structure only, serves every
 * event to every caller, declares its head as the backup-safe watermark and
 * checks no claimed time against its clock. A test that needs the RPC
 * handlers too uses `Sync.layerHubTrusted` of the hub entry.
 */
import { Layer } from "effect"

import { atHead } from "../hub/BackupSafe.js"
import { make, SyncServer } from "../hub/SyncServer.js"

import type { HubStore } from "../hub/SyncServer.js"

export const trustedServer: Layer.Layer<SyncServer, never, HubStore> = Layer.effect(
	SyncServer,
	make({ backupSafe: atHead, clockAhead: false })
)
