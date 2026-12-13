/**
 * Admission's authorship checks on the hub (I05): an actor backlink must name
 * the authenticated caller (`AuthorMismatch`), and a tag of authoring class
 * `"hub"` is never admitted from a device (`AuthoringClassRefused`). Both are
 * refusals for good, every event of the chain `refused` with the error's tag.
 */
import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S } from "effect"

import * as Authentication from "../../../causalog/src/Authentication.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventSyncHandlers } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { syncAuthentication, syncBearerClient, SyncProtocolClient, syncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { WireChainSchema } from "../protocol/WireChain.js"

const registry = Registry.define({
	Identity: {
		// Of authoring class "hub" (the default): only the hub opens accounts.
		AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
	},
	Cases: {
		CaseOpened: {
			payload: { title: S.String },
			backlinks: { openedBy: "AccountOpened" },
			actor: ["openedBy"],
			oneFactPer: "content",
			authoring: "device",
		},
	},
})

/** The account each test subject signs in as: filled when the hub's accounts are seeded. */
const accounts = new Map<string, string>()

const hub = (version?: number) =>
	EventSyncHandlers.pipe(
		Layer.provideMerge(SyncServerLive.pipe(Layer.provideMerge(Memory.layer(registry)))),
		Layer.provideMerge(
			syncAuthentication({
				actor: (authenticated) =>
					Authentication.toActor(authenticated, {
						principals: ({ subject }) => ({ account: accounts.get(subject.id) ?? subject.id }),
					}),
			}).pipe(Layer.provide(Authentication.layer(Authentication.test({ "token-alice": { subject: "alice" } }))))
		),
		Layer.provideMerge(syncBearerClient("token-alice")),
		Layer.provideMerge(version === undefined ? SyncProtocolClient : syncProtocolClient(version))
	)

/** Alice's and Bob's accounts, opened on the hub. */
const seedAccounts = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(registry)
			.add("alice", { tag: "AccountOpened", payload: { email: "alice@example.com" }, backlinks: {} })
			.add("bob", { tag: "AccountOpened", payload: { email: "bob@example.com" }, backlinks: {} })
	)
	accounts.set("alice", toWireEventId(ids.alice))
	return { alice: toWireEventId(ids.alice), bob: toWireEventId(ids.bob) }
})

/** One event as a device sends it, in a chain of its own. */
const chainOf = (
	tag: string,
	payload: Record<string, unknown>,
	backlinks: Record<string, string>,
	now: DateTime.Utc
) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "alice-phone",
		createdAt: DateTime.formatIso(now),
		events: [
			{
				id: toWireEventId(hashEvent({ tag, payload, occurredAt: now, backlinks })),
				tag,
				payload,
				backlinks,
				occurredAt: DateTime.formatIso(now),
			},
		],
	})

describe("the hub admits a chain's authors (I05)", () => {
	it.layer(hub())("current version", (it) => {
		it.effect("admits a device tag whose actor backlink is the caller; refuses one naming another", () =>
			Effect.gen(function* () {
				const { alice, bob } = yield* seedAccounts
				const now = yield* DateTime.now
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const own = chainOf("CaseOpened", { title: "late" }, { openedBy: alice }, now)
				const spoofed = chainOf("CaseOpened", { title: "lost" }, { openedBy: bob }, now)
				const { results } = yield* client.SubmitBatch({ chains: [own, spoofed], origin: "alice-phone" })

				expect(results[0]?.error).toBeUndefined()
				expect(results[0]?.verdicts.map((v) => v.verdict)).toEqual(["admitted"])
				expect(results[1]?.error).toMatchObject({
					_tag: "AuthorMismatch",
					chainId: spoofed.chainId,
					eventId: spoofed.events[0]!.id,
					tag: "CaseOpened",
					backlinkKey: "openedBy",
					principal: "account",
					targetId: bob,
				})
				expect(results[1]?.verdicts).toEqual([
					{ eventId: spoofed.events[0]!.id, verdict: "refused", reason: "AuthorMismatch" },
				])
			}).pipe(Effect.scoped)
		)

		it.effect("refuses a hub-class tag from a device with AuthoringClassRefused, and stores nothing", () =>
			Effect.gen(function* () {
				yield* seedAccounts
				const now = yield* DateTime.now
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const opened = chainOf("AccountOpened", { email: "mallory@example.com" }, {}, now)
				const { results } = yield* client.SubmitBatch({ chains: [opened], origin: "alice-phone" })

				expect(results[0]?.error).toMatchObject({ _tag: "AuthoringClassRefused", tag: "AccountOpened" })
				expect(results[0]?.verdicts.map((v) => [v.verdict, v.reason])).toEqual([["refused", "AuthoringClassRefused"]])
				const store = yield* EventStore
				const held = yield* store.getById(opened.events[0]!.id).pipe(Effect.option)
				expect(held._tag).toBe("None")
			}).pipe(Effect.scoped)
		)
	})

	it.layer(hub(5))("a version 5 device", (it) => {
		it.effect("gets the refusal as a final SyncPersistenceError, the verdicts naming the reason", () =>
			Effect.gen(function* () {
				const { bob } = yield* seedAccounts
				const now = yield* DateTime.now
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const spoofed = chainOf("CaseOpened", { title: "lost" }, { openedBy: bob }, now)
				const { results } = yield* client.SubmitBatch({ chains: [spoofed], origin: "alice-phone" })

				expect(results[0]?.error).toMatchObject({ _tag: "SyncPersistenceError", retryable: false })
				expect(results[0]?.verdicts.map((v) => [v.verdict, v.reason])).toEqual([["refused", "AuthorMismatch"]])
			}).pipe(Effect.scoped)
		)
	})
})
