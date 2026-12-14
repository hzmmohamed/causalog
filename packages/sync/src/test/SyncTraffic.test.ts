/**
 * Recorded sync traffic replays against the current hub (SP01, DR-21,
 * `docs/architecture/evolution.md` §3): every session recorded at a version the
 * hub still answers (the previous and the current) is sent again, as recorded,
 * to a fresh hub; its requests must still decode, and its answers must decode
 * and say what they said when recorded.
 *
 * To record the current version's sessions (after a wire change bumps
 * `PROTOCOL_VERSION`, keep the previous version's directory and add the new one):
 *
 *     CAUSALOG_RECORD_SYNC_TRAFFIC=1 pnpm --filter causalog exec vitest run src/test/SyncTraffic.test.ts
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import {
	handshakeRequest,
	MINIMUM_PROTOCOL_VERSION,
	PROTOCOL_VERSION,
	SYNC_PROTOCOL_HEADER,
} from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { BOOK, libraryRegistry, MARY } from "../../../causalog/src/test/libraryFixture.js"
import {
	answerIsFixed,
	decodeRequest,
	decodeResponse,
	record,
	recordedVersions,
	replay,
	sessionsOf,
	stable,
	type Step,
	TRAFFIC_DIR,
} from "./syncTraffic.js"

// ============================================================================
// The sessions recorded at the current version
// ============================================================================

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const iso = DateTime.formatIso(at)
const event = (tag: string, payload: unknown, backlinks: Record<string, ReturnType<typeof toWireEventId>>) => ({
	id: toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks })),
	tag,
	payload,
	backlinks,
	occurredAt: iso,
})
const member = event("MemberRegistered", MARY, {})
const book = event("BookAdded", BOOK, {})
const loan = event("BookLoaned", {}, { book: book.id, member: member.id })

const LIBRARY_CHAIN = "0190a000-0000-7000-8000-000000000001"
const UNKNOWN_CHAIN = "0190a000-0000-7000-8000-0000000000ff"
const libraryChain = { chainId: LIBRARY_CHAIN, origin: "phone-1", createdAt: iso, events: [member, book, loan] }
const ROOTS_CHAIN = "0190a000-0000-7000-8000-000000000002"
const LOAN_CHAIN = "0190a000-0000-7000-8000-000000000003"
const FORGED_CHAIN = "0190a000-0000-7000-8000-000000000004"
const rootsChain = { chainId: ROOTS_CHAIN, origin: "phone-1", createdAt: iso, events: [member, book] }
const loanChain = { chainId: LOAN_CHAIN, origin: "phone-1", createdAt: iso, events: [loan] }
/** An event whose id is not the hash of its content: refused. */
const forged = { ...event("MemberRegistered", { name: "Eve" }, {}), id: event("MemberRegistered", { name: "Bob" }, {}).id }
const forgedChain = { chainId: FORGED_CHAIN, origin: "phone-1", createdAt: iso, events: [forged] }

const v = { [SYNC_PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }
const submitLibrary: Step = { rpc: "SubmitBatch", headers: v, request: { chains: [libraryChain], origin: "phone-1" } }

const SESSIONS: Record<string, { readonly description: string; readonly steps: ReadonlyArray<Step> }> = {
	"handshake.json": {
		description: "Handshake at the current version, one below the window and one above it",
		steps: [
			{ rpc: "Handshake", headers: {}, request: handshakeRequest(libraryRegistry, "phone-1") },
			{
				rpc: "Handshake",
				headers: {},
				request: { ...handshakeRequest(libraryRegistry), protocolVersion: MINIMUM_PROTOCOL_VERSION - 1 },
			},
			{
				rpc: "Handshake",
				headers: {},
				request: { ...handshakeRequest(libraryRegistry), protocolVersion: PROTOCOL_VERSION + 1 },
			},
		],
	},
	"submit-batch.json": {
		description:
			"A chain of three events acknowledged, the same chain again (acknowledged: its events admitted), and a batch without the version header",
		steps: [
			submitLibrary,
			submitLibrary,
			{ rpc: "SubmitBatch", headers: {}, request: { chains: [], origin: "phone-1" } },
		],
	},
	"submit-batch-order.json": {
		description:
			"Results in the request's order: a chain listed before the chain it depends on, and a refused chain",
		steps: [
			{
				rpc: "SubmitBatch",
				headers: v,
				request: { chains: [loanChain, rootsChain, forgedChain], origin: "phone-1" },
			},
		],
	},
	"fetch-event.json": {
		description: "An event the hub holds, and one it does not",
		steps: [
			submitLibrary,
			{ rpc: "FetchEvent", headers: v, request: { eventId: loan.id } },
			{
				rpc: "FetchEvent",
				headers: v,
				request: { eventId: toWireEventId(hashEvent({ tag: "MemberRegistered", payload: { name: "Nobody" }, occurredAt: at, backlinks: {} })) },
			},
		],
	},
	"fetch-by-filter.json": {
		description: "The loans tracing to a member, with their ancestor closure",
		steps: [
			submitLibrary,
			{
				rpc: "FetchByFilter",
				headers: v,
				request: {
					filters: [{ eventTag: "BookLoaned", payloadPredicate: true, tracesTo: { MemberRegistered: [member.id] } }],
					limit: 10,
				},
			},
		],
	},
	"fetch-aliases.json": {
		description: "The hub's history rewrites after the device's alias-map version: none on a hub that holds none (version 4)",
		steps: [
			submitLibrary,
			{ rpc: "FetchAliases", headers: v, request: { after: 0 } },
			{ rpc: "FetchAliases", headers: v, request: { after: 3 } },
		],
	},
	"is-processed.json": {
		description: "Removed in version 2: refused with ProtocolTooNew { maximum: 1 }; declared while version 4 is in the window",
		steps: [
			submitLibrary,
			{ rpc: "IsProcessed", headers: v, request: { chainId: LIBRARY_CHAIN } },
			{ rpc: "IsProcessed", headers: v, request: { chainId: UNKNOWN_CHAIN } },
		],
	},
}

// ============================================================================
// Recording (on request) and replay
// ============================================================================

if (process.env["CAUSALOG_RECORD_SYNC_TRAFFIC"] === "1") {
	it.effect(`records the v${PROTOCOL_VERSION} sessions`, () =>
		Effect.gen(function* () {
			const dir = join(TRAFFIC_DIR, `v${PROTOCOL_VERSION}`)
			mkdirSync(dir, { recursive: true })
			for (const [file, { description, steps }] of Object.entries(SESSIONS)) {
				const session = yield* record(PROTOCOL_VERSION, description, steps)
				writeFileSync(join(dir, file), `${JSON.stringify(session, null, "\t")}\n`)
			}
		})
	)
}

describe("recorded sync traffic", () => {
	const window = recordedVersions().filter((n) => n >= MINIMUM_PROTOCOL_VERSION && n <= PROTOCOL_VERSION)

	it("is recorded for the current version and the previous one the hub answers", () => {
		expect(window).toContain(PROTOCOL_VERSION)
		if (PROTOCOL_VERSION - 1 >= MINIMUM_PROTOCOL_VERSION) expect(window).toContain(PROTOCOL_VERSION - 1)
	})

	it(`covers every RPC at v${PROTOCOL_VERSION}`, () => {
		const recorded = new Set(sessionsOf(PROTOCOL_VERSION).flatMap(([, s]) => s.exchanges.map((x) => x.rpc)))
		expect([...recorded].sort()).toEqual([...EventSyncRpcs.requests.keys()].sort())
	})

	it(`records the current sessions as committed at v${PROTOCOL_VERSION}`, () => {
		expect(sessionsOf(PROTOCOL_VERSION).map(([file]) => file)).toEqual(Object.keys(SESSIONS).sort())
	})

	for (const version of window) {
		for (const [file, session] of sessionsOf(version)) {
			it.effect(`v${version}/${file} replays against the v${PROTOCOL_VERSION} hub`, () =>
				Effect.gen(function* () {
					expect(session.protocolVersion).toBe(version)
					for (const exchange of session.exchanges) {
						expect(() => decodeRequest(exchange)).not.toThrow()
						expect(() => decodeResponse(exchange)).not.toThrow()
					}
					const answers = yield* replay(session)
					expect(answers.map((x) => x.rpc)).toEqual(session.exchanges.map((x) => x.rpc))
					for (const [i, answer] of answers.entries()) {
						expect(() => decodeResponse(answer)).not.toThrow()
						const recorded = session.exchanges[i]!
						if (!answerIsFixed(session, recorded)) continue
						const otherWindow = version !== PROTOCOL_VERSION
						expect(stable(answer.response, otherWindow), `${file} exchange ${i} (${answer.rpc})`).toEqual(
							stable(recorded.response, otherWindow)
						)
					}
				})
			)
		}
	}
})
