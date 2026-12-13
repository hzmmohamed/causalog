/**
 * Recorded sync traffic (SP01, `docs/spec/sync-protocol.md` §9): sessions of
 * request/response pairs as they cross the wire, in JSON, one directory per
 * protocol version under `sync-traffic/v<N>/`.
 *
 * `record` runs a session's steps against a fresh hub and keeps each request's
 * headers, its encoded payload and the encoded exit the hub answered. `replay`
 * sends a recorded session's requests, as recorded, to a fresh hub of the
 * current code and returns each answer encoded the same way, so a test can
 * check that the hub still reads version N-1 and that the device can read what
 * it answers. Encodings are the RPC layer's own (`Schema.toCodecJson` of the
 * payload and of `Rpc.exitSchema`), so the JSON here is the JSON on the wire.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { Rpc, RpcClient, RpcMiddleware, RpcTest } from "effect/rpc"
import { Effect, Exit, Layer, Schema } from "effect"

import { Memory } from "../../../causalog/src/memory.js"
import { parseProtocolHeader, SYNC_PROTOCOL_HEADER } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { SyncCaller, SyncAuthMiddleware, SyncProtocolMiddleware } from "../protocol/SyncRpcMiddleware.js"
import { EventSyncHandlers, SyncHubInstance } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"

export const TRAFFIC_DIR = join(import.meta.dirname, "sync-traffic")

/** One RPC call as it crossed the wire. */
export interface Exchange {
	readonly rpc: string
	/** The headers the device sent (the RPC envelope's headers). */
	readonly headers: Readonly<Record<string, string>>
	/** The payload, JSON-encoded as the RPC layer encodes it. */
	readonly request: unknown
	/** The exit the hub answered, JSON-encoded as the RPC layer encodes it. */
	readonly response: unknown
}

/** A recorded session: replayed in order against one fresh hub. */
export interface Session {
	readonly protocolVersion: number
	readonly description: string
	readonly exchanges: ReadonlyArray<Exchange>
}

/** A step of a session to record: an RPC, its payload as JSON on the wire, and the headers to send. */
export interface Step {
	readonly rpc: string
	readonly headers: Readonly<Record<string, string>>
	readonly request: unknown
}

const rpcs = EventSyncRpcs.requests as ReadonlyMap<string, Rpc.AnyWithProps>

const rpcNamed = (tag: string): Rpc.AnyWithProps => {
	const rpc = rpcs.get(tag)
	if (rpc === undefined) throw new Error(`sync traffic: no RPC named ${tag}`)
	return rpc
}

/** The JSON codecs the RPC layer uses on the wire, untyped: a session names its RPC by string. */
type WireCodec = Schema.Codec<unknown, unknown>
const payloadCodec = (tag: string) => Schema.toCodecJson(rpcNamed(tag).payloadSchema) as unknown as WireCodec
const exitCodec = (tag: string) => Schema.toCodecJson(Rpc.exitSchema(rpcNamed(tag))) as unknown as WireCodec

/** Decodes a recorded request with the current code's payload schema (throws when it no longer reads). */
export const decodeRequest = (exchange: Pick<Exchange, "rpc" | "request">): unknown =>
	Schema.decodeUnknownSync(payloadCodec(exchange.rpc))(exchange.request)

/** Decodes a recorded response with the current code's exit schema (throws when it no longer reads). */
export const decodeResponse = (exchange: Pick<Exchange, "rpc" | "response">): Exit.Exit<unknown, unknown> =>
	Schema.decodeUnknownSync(exitCodec(exchange.rpc))(exchange.response) as Exit.Exit<unknown, unknown>

const TestAuth = Layer.succeed(SyncAuthMiddleware, (effect, _options) =>
	Effect.provideService(effect, SyncCaller, { sub: "recorded-device" })
)
const AuthClient = RpcMiddleware.layerClient(SyncAuthMiddleware, ({ request, next }) => next(request))
/** The recorded headers are sent as they are: the client adds no version header of its own. */
const AsRecordedClient = RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) => next(request))

/** A fresh hub on a memory store of the library registry. */
const freshHub = () =>
	Layer.fresh(EventSyncHandlers).pipe(
		Layer.provideMerge(Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(AuthClient),
		Layer.provideMerge(AsRecordedClient),
		Layer.provide(Layer.succeed(SyncHubInstance, "recorded-hub"))
	)

/** Decodes the step's request, sends it as `rpc` with `headers`; returns it with the encoded exit. */
const exchange = (
	client: (tag: string, payload: unknown) => Effect.Effect<unknown, unknown>,
	step: Step
): Effect.Effect<Exchange> =>
	Effect.gen(function* () {
		const exit = yield* client(step.rpc, decodeRequest(step)).pipe(
			RpcClient.withHeaders(step.headers),
			Effect.exit
		)
		return {
			rpc: step.rpc,
			headers: step.headers,
			request: step.request,
			response: Schema.encodeUnknownSync(exitCodec(step.rpc))(exit),
		}
	})

const runSteps = (steps: ReadonlyArray<Step>): Effect.Effect<ReadonlyArray<Exchange>> =>
	Effect.gen(function* () {
		const client = (yield* RpcTest.makeClient(EventSyncRpcs, { flatten: true })) as unknown as (
			tag: string,
			payload: unknown
		) => Effect.Effect<unknown, unknown>
		const out: Array<Exchange> = []
		for (const step of steps) out.push(yield* exchange(client, step))
		return out
	}).pipe(Effect.scoped, Effect.provide(freshHub())) as Effect.Effect<ReadonlyArray<Exchange>>

/** Records `steps` against a fresh hub of the current code. */
export const record = (protocolVersion: number, description: string, steps: ReadonlyArray<Step>) =>
	Effect.map(runSteps(steps), (exchanges): Session => ({ protocolVersion, description, exchanges }))

/** Sends a recorded session's requests, decoded by the current code, to a fresh hub; returns its answers. */
export const replay = (session: Session): Effect.Effect<ReadonlyArray<Exchange>> => runSteps(session.exchanges)

/**
 * The protocol version an exchange's request names: `Handshake`'s body, every
 * other RPC's header; `undefined` when it names none.
 */
export const requestedVersion = (exchange: Pick<Exchange, "rpc" | "headers" | "request">): number | undefined => {
	if (exchange.rpc === "Handshake") {
		const body = exchange.request as { readonly protocolVersion?: unknown }
		return typeof body.protocolVersion === "number" ? body.protocolVersion : undefined
	}
	return parseProtocolHeader(exchange.headers[SYNC_PROTOCOL_HEADER])
}

/**
 * Whether a replayed answer must equal the recorded one: not when the request
 * names a version newer than its session's. That request was answered by the
 * window of the hub that recorded it (refused as too new) and is answered by
 * today's window; it is not traffic of the session's version.
 */
export const answerIsFixed = (session: Pick<Session, "protocolVersion">, exchange: Exchange): boolean => {
	const version = requestedVersion(exchange)
	return version === undefined || version <= session.protocolVersion
}

/** Fields that differ between two runs of the same session: the hub's clock and instance. */
const VOLATILE = new Set(["serverTime", "persistedAt", "originalAckTime", "hubInstance"])

/**
 * Fields that say the answering hub's window (`docs/spec/sync-protocol.md` §3): the handshake's
 * `minimumVersion` and a version refusal's `minimum` or `maximum`. A session of an earlier version was
 * answered by an earlier window, so these differ when it replays against this hub.
 */
const WINDOW = new Set(["minimumVersion", "minimum", "maximum"])

/**
 * A response with its volatile fields replaced, for comparing a replay with its recording; with
 * `otherWindow`, the window's fields too (a session recorded at an earlier version).
 */
export const stable = (json: unknown, otherWindow = false): unknown =>
	Array.isArray(json)
		? json.map((x) => stable(x, otherWindow))
		: json !== null && typeof json === "object"
			? Object.fromEntries(
					Object.entries(json).map(([k, v]) => [
						k,
						VOLATILE.has(k) || (otherWindow && WINDOW.has(k)) ? "<volatile>" : stable(v, otherWindow),
					])
				)
			: json

/** The recorded protocol versions on disk, ascending. */
export const recordedVersions = (): ReadonlyArray<number> =>
	readdirSync(TRAFFIC_DIR, { withFileTypes: true })
		.filter((d) => d.isDirectory() && /^v[0-9]+$/.test(d.name))
		.map((d) => Number(d.name.slice(1)))
		.sort((a, b) => a - b)

/** The sessions recorded at `version`, by file name. */
export const sessionsOf = (version: number): ReadonlyArray<readonly [string, Session]> => {
	const dir = join(TRAFFIC_DIR, `v${version}`)
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => [f, JSON.parse(readFileSync(join(dir, f), "utf8")) as Session] as const)
}
