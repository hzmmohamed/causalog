/**
 * `SyncHub.make`'s own options, over the object's fetch on the shim's storage: the caller's `actor` (its principals
 * and its `app`), the `credential` read from a request, and the registry the unit must serve.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer, Schema as S, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"

import { Authentication, EventStore, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncProtocol, SyncRpc, SyncRpcMiddleware, WireChain } from "@causalog/sync"
import { Admission, BackupSafe, Quarantine, Receive } from "@causalog/sync/hub"
import * as Do from "../index.js"
import { SyncHub } from "../sync.js"
import { DurableObjectStorage } from "../testing.js"

import type { Context } from "effect"
import type { Actor } from "causalog"
import type { Store } from "causalog/store"

/** A depot's scanners: each scan names the scanner that made it, filled from the caller's device. */
const depot = Registry.define({
	Depot: {
		ScannerEnrolled: { payload: { serial: S.String }, oneFactPer: ["serial"] },
		ParcelScanned: {
			payload: { ref: S.String },
			backlinks: { scannedBy: "ScannerEnrolled" },
			actor: { scannedBy: "device" },
			oneFactPer: ["ref"],
			authoring: "device",
		},
	},
	Quarantine: Quarantine.events,
})

interface DepotApp {
	readonly depot: string
}

const tokens = Authentication.test({
	"scanner-token": { subject: "scanner-1" },
	"scanner-1:key-secret": { subject: "scanner-1" },
})

/** The unit store of a fresh object's storage under `registry`, built in the scope. */
const unitOf = (registry: Registry.Any) =>
	Effect.gen(function* () {
		const storage = yield* Effect.acquireRelease(
			Effect.sync(() => DurableObjectStorage.make()),
			(s) => Effect.sync(() => s.close())
		)
		return yield* Layer.buildWithScope(Do.UnitStore.layer(registry, { storage }), yield* Scope.Scope)
	})

/** The object's fetch: `hub` on `unit`, its callers authenticated by the tokens. */
const fetchOf =
	(hub: SyncHub.SyncHub, unit: Context.Context<Store.Hub>): typeof globalThis.fetch =>
	(input, init) =>
		Effect.runPromise(
			hub.fetch(new Request(input, init)).pipe(Effect.provide(unit), Effect.provide(Authentication.layer(tokens)))
		)

/** An RPC client of the hub behind `fetch`, sending `headers` as its credentials. */
const clientOf = (fetch: typeof globalThis.fetch, headers: Readonly<Record<string, string>>) =>
	RpcClient.make(SyncRpc.EventSyncRpcs).pipe(
		Effect.provide(
			Layer.mergeAll(
				RpcClient.layerProtocolHttp({ url: "http://depot.test/rpc" }).pipe(
					Layer.provide(RpcSerialization.layerNdjson),
					Layer.provide(FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))))
				),
				SyncRpcMiddleware.layerCredentialsClient(headers),
				SyncRpcMiddleware.layerProtocolClient()
			)
		)
	)

/** Enrols scanner-1 on the unit; its event's id, as the wire names it. */
const enrol = (unit: Context.Context<Store.Hub>) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(depot).add("scanner", { tag: "ScannerEnrolled", payload: { serial: "S-1" }, backlinks: {} })
		)
	).pipe(
		Effect.map((result) => String(result.ids.scanner)),
		Effect.provide(unit)
	)

/** One scan, as scanner-1 sends it, naming `scannedBy`. */
const scanBy = (scannedBy: string, ref: string) => {
	const now = DateTime.nowUnsafe()
	const backlinks = { scannedBy }
	const payload = { ref }
	return S.decodeSync(WireChain.WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "scanner-1",
		createdAt: DateTime.formatIso(now),
		events: [
			{
				id: String(hashEvent({ tag: "ParcelScanned", payload, occurredAt: now, backlinks })),
				tag: "ParcelScanned",
				payload,
				backlinks,
				occurredAt: DateTime.formatIso(now),
			},
		],
	})
}

/** The verdicts and reasons of a `SubmitBatch` answer's first chain. */
const firstVerdicts = (answer: { readonly results: ReadonlyArray<unknown> }) =>
	((answer.results[0] as { readonly verdicts: ReadonlyArray<{ readonly verdict: string; readonly reason?: string }> })
		.verdicts).map((v) => [v.verdict, v.reason])

/** The hub of the depot, recording the `app` of each actor `admit` judges. */
const depotHub = (seen: Array<unknown>, options: Pick<SyncHub.Options<DepotApp>, "actor" | "credential"> = {}) =>
	SyncHub.make<DepotApp>(depot, {
		admit: Admission.make<typeof depot, Actor.Value<DepotApp>>(depot, {
			standing: (actor) =>
				Effect.sync(() => {
					seen.push(actor.app)
					return Admission.everything
				}),
		}),
		receive: Receive.everything,
		backupSafe: BackupSafe.atHead,
		...options,
	})

/** scanner-1's actor: its account, the enrolled scanner as its device, and the depot it works at. */
const scannerActor = (scanner: () => string) => (authenticated: Authentication.Authenticated<unknown>) =>
	Authentication.toActor<unknown, DepotApp>(authenticated, {
		principals: ({ subject }) => ({ account: subject.id, device: scanner() }),
		app: () => ({ depot: "north" }),
	})

describe("SyncHub.make's options", () => {
	it.effect("an `actor` mapping reaches `admit`, with its `app`, and names the caller's device", () =>
		Effect.gen(function* () {
			const unit = yield* unitOf(depot)
			const scanner = yield* enrol(unit)
			const seen: Array<unknown> = []
			const hub = depotHub(seen, { actor: scannerActor(() => scanner) })
			const client = yield* clientOf(fetchOf(hub, unit), { authorization: "Bearer scanner-token" })
			const answer = yield* client.SubmitBatch({ chains: [scanBy(scanner, "P-1")], origin: "scanner-1" })
			expect(firstVerdicts(answer)).toEqual([["admitted", undefined]])
			expect(seen).toContainEqual({ depot: "north" })
		}).pipe(Effect.scoped)
	)

	it.effect("without the mapping, a scan naming the caller's device is refused AuthorMismatched", () =>
		Effect.gen(function* () {
			const unit = yield* unitOf(depot)
			const scanner = yield* enrol(unit)
			const seen: Array<unknown> = []
			const client = yield* clientOf(fetchOf(depotHub(seen), unit), { authorization: "Bearer scanner-token" })
			const answer = yield* client.SubmitBatch({ chains: [scanBy(scanner, "P-2")], origin: "scanner-1" })
			expect(firstVerdicts(answer)).toEqual([["refused", "AuthorMismatched"]])
		}).pipe(Effect.scoped)
	)

	it.effect("a service key, read from the header `credential` names, authenticates the caller", () =>
		Effect.gen(function* () {
			const unit = yield* unitOf(depot)
			const scanner = yield* enrol(unit)
			const seen: Array<unknown> = []
			const hub = depotHub(seen, { actor: scannerActor(() => scanner), credential: { serviceKeyHeader: "x-scanner-key" } })
			const client = yield* clientOf(fetchOf(hub, unit), { "x-scanner-key": "scanner-1:key-secret" })
			const answer = yield* client.SubmitBatch({ chains: [scanBy(scanner, "P-3")], origin: "scanner-1" })
			expect(firstVerdicts(answer)).toEqual([["admitted", undefined]])

			// The same header on a hub that was not told to read it is no credential.
			const bare = yield* clientOf(fetchOf(depotHub(seen), unit), { "x-scanner-key": "scanner-1:key-secret" })
			const refused = yield* Effect.exit(bare.SubmitBatch({ chains: [scanBy(scanner, "P-4")], origin: "scanner-1" }))
			expect(Exit.isFailure(refused) && JSON.stringify(refused.cause).includes("SyncAuthDenied")).toBe(true)
		}).pipe(Effect.scoped)
	)

	it.effect("a unit of another registry is a defect; one of an equal registry is served", () =>
		Effect.gen(function* () {
			const handshake = (unit: Context.Context<Store.Hub>) =>
				Effect.flatMap(clientOf(fetchOf(depotHub([]), unit), { authorization: "Bearer scanner-token" }), (client) =>
					client.Handshake(SyncProtocol.handshakeRequest(depot, "scanner-1"))
				)

			// Another registry: the object's fetch dies, naming why.
			const library = Registry.define({ Library: { BookAdded: { payload: { n: S.Number }, oneFactPer: ["n"] } } })
			const other = yield* unitOf(library)
			const died = yield* Effect.exit(
				Effect.promise(() => fetchOf(depotHub([]), other)("http://depot.test/rpc", { method: "POST", body: "" }))
			)
			expect(Exit.isFailure(died)).toBe(true)
			expect(String(Exit.isFailure(died) ? died.cause : "")).toContain("of another registry than the hub was made for")

			// The same definition, defined again: another object, the same fingerprint, served.
			const again = Registry.define({
				Depot: {
					ScannerEnrolled: { payload: { serial: S.String }, oneFactPer: ["serial"] },
					ParcelScanned: {
						payload: { ref: S.String },
						backlinks: { scannedBy: "ScannerEnrolled" },
						actor: { scannedBy: "device" },
						oneFactPer: ["ref"],
						authoring: "device",
					},
				},
				Quarantine: Quarantine.events,
			})
			expect(again).not.toBe(depot)
			expect(Registry.fingerprint(again)).toBe(Registry.fingerprint(depot))
			const answer = yield* handshake(yield* unitOf(again))
			expect(answer.protocolVersion).toBe(SyncProtocol.PROTOCOL_VERSION)
		}).pipe(Effect.scoped)
	)
})
