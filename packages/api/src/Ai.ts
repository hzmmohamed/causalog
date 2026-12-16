/**
 * The `Api` as tools for agents (U02, R2C-17): one tool per exposed command
 * and query, on `effect/ai`'s `Toolkit`, served over MCP by `McpServer`.
 *
 *     const tools = Ai.toToolkit(LibraryApi)          // a Toolkit: LoanBook, LoansOf, …
 *     const handlers = Ai.toolkitHandlers(LibraryApi) // its handlers, run against the store
 *     Ai.mcpTools(LibraryApi)                         // the tools registered on an McpServer
 *     Ai.toMcp(LibraryApi)                            // an MCP endpoint on a host's HttpRouter
 *
 * A tool is named as its command or query. Its description is the query's
 * `description` followed by its sources and fold printed as Cypher/GQL
 * (`Query.describe`, QL07), or the command's (the `description`
 * annotation `Command.make` sets on its input schema; what the OpenAPI
 * document shows too).
 *
 * A command's tool takes the command's encoded input and answers with what
 * the command's procedure answers (`ids`, `all`, `appended`,
 * `position`, `reply`); a query's tool takes its parameters and answers with
 * `{ value, frontier }`. A query's tool is marked read-only; a command's tool
 * only appends, so it is marked neither read-only nor destructive.
 *
 * A failure is the tool's result, not an error of the call: over MCP, a
 * result with `isError: true`, its text the failure as tagged JSON (a refusal
 * is `{ "_tag": "RequirementFailed", "errorTypeName": …, … }`, as the error
 * catalogue names it) and its `_meta` classification `{ kind: "failure", tag }`.
 * Arguments that do not match the tool's input schema are refused by the MCP
 * server before the command runs (`invalidInput`); an input its schema then
 * refuses is `InvalidInput`. A defect is an internal error with no detail,
 * its cause logged on the server.
 *
 * The request-context middleware of `Api.withRequestContext` runs for every
 * call, with the HTTP request's headers when the tools are served over HTTP
 * (`toMcp`) and no headers otherwise.
 *
 * Options ({@link ToolkitOptions}): `confirm` makes a command's tool plan
 * and propose instead of run (`Proposals`; `confirm(api, id)` runs it, and
 * is never a tool); `mode: "catalogue"` gives two tools, `find_operations`
 * and `run_operation`, instead of one per operation.
 *
 * Limit (the same Alchemy states): every caller is listed every exposed
 * tool (no per-caller tool listing). Who may call what is `access` (later).
 *
 * @module
 */
import { Clock, Context, Data, Effect, Layer, Option, Ref, Schema as S, SchemaAST } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { Headers, HttpServerRequest } from "effect/http"
import { PersistedStorageError } from "causalog"

import { commandFailure, commandSuccess, queryDescription, querySuccess } from "./Rpc.js"

import type { Any, Requirements } from "./Api.js"
import type { Cause } from "effect"
import type { HttpRouter } from "effect/http"

/** The tool names of an `Api`: its exposed commands and queries. */
export type ToolName<A extends Any> = A["exposed"]["commands"][number] | A["exposed"]["queries"][number]

/** The tools of an `Api`, by name. */
export type Tools<A extends Any> = { readonly [N in ToolName<A>]: Tool.Any }

/**
 * How an `Api` becomes tools (`toToolkit`, `toolkitHandlers`, `mcpTools`, `toMcp`).
 *
 * - `confirm`: the commands a person confirms before they run (`"all"`, or
 *   their names). Their tools don't run: they plan (`CommandDefinition.plan`,
 *   with the request's context) and answer a proposal kept by `Proposals`;
 *   `confirm(api, id)` runs it, and is never a tool, so a model can't
 *   confirm its own proposal.
 * - `mode`: `"operations"` (one tool per exposed command and query, the
 *   default) or `"catalogue"`: two tools whatever the `Api`'s size,
 *   `find_operations` (search, with each operation's parameter schema) and
 *   `run_operation` (by name, input as JSON text), so a model's tool list
 *   and prompt cache stay the same as the `Api` grows.
 */
export interface ToolkitOptions {
	readonly confirm?: "all" | ReadonlyArray<string>
	readonly mode?: "operations" | "catalogue"
}

/** What a tool needing confirmation answers: the proposal, nothing run. */
export interface Proposal {
	readonly id: string
	readonly command: string
	/** The command's encoded input, exactly what `confirm` runs. */
	readonly input: unknown
	/** SHA-256 (hex) of `input` as canonical JSON; `confirm` checks it. */
	readonly inputHash: string
	/** What the run would append (`CommandPlan`). */
	readonly plan: unknown
	/** Epoch milliseconds after which `confirm` refuses it. */
	readonly expiresAt: number
}

/** `confirm` found no proposal: never made, already taken, or expired. */
export class ProposalNotFound extends Data.TaggedError("ProposalNotFound")<{ readonly id: string }> {}

/**
 * Where proposals wait for a person (a port: memory here, a table or a KV
 * store in an app). `take` hands a proposal out once, and never after it
 * expired.
 */
export class Proposals extends Context.Service<
	Proposals,
	{
		readonly put: (proposal: Proposal) => Effect.Effect<void>
		readonly get: (id: string) => Effect.Effect<Option.Option<Proposal>>
		readonly take: (id: string) => Effect.Effect<Option.Option<Proposal>>
	}
>()("@causalog/api/Ai/Proposals") {
	/** Proposals in memory, for one process (tests, a single server). */
	static readonly layerMemory: Layer.Layer<Proposals> = Layer.effect(
		Proposals,
		Effect.gen(function* () {
			const store = yield* Ref.make(new Map<string, Proposal>())
			const live = (id: string) =>
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					Effect.map(Ref.get(store), (map) => Option.filter(Option.fromUndefinedOr(map.get(id)), (p) => p.expiresAt > now))
				)
			return Proposals.of({
				put: (proposal) => Ref.update(store, (map) => new Map(map).set(proposal.id, proposal)),
				get: live,
				take: (id) =>
					Effect.tap(live(id), () =>
						Ref.update(store, (map) => {
							const next = new Map(map)
							next.delete(id)
							return next
						})
					),
			})
		})
	)
}

/** How long a proposal can be confirmed. */
export const PROPOSAL_TTL_MILLIS = 30 * 60 * 1000

const canonical = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(canonical)
		: typeof value === "object" && value !== null
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [key, canonical((value as Record<string, unknown>)[key])])
				)
			: value

/** SHA-256 (hex) of `value` as canonical JSON (Web Crypto: Node, workers, browsers). */
const hashOf = (value: unknown): Effect.Effect<string> =>
	Effect.promise(async () => {
		const digest = await globalThis.crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(JSON.stringify(canonical(value)))
		)
		return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
	})

const needsConfirmation = (options: ToolkitOptions | undefined, command: string): boolean =>
	options?.confirm === "all" || (options?.confirm ?? []).includes(command)

/** The proposal a tool answers instead of running its command. */
const ProposalAnswer = S.Struct({
	proposal: S.Struct({ id: S.String, command: S.String, expiresAt: S.Number, plan: S.Unknown }),
})

/** The `description` annotation of `schema`, or `fallback`. */
const descriptionOf = (schema: S.Top, fallback: string): string =>
	SchemaAST.resolveDescription(schema.ast) ?? fallback

/**
 * A tool's parameters from `schema`: its encoded side (what a caller sends),
 * or `Tool.EmptyParams` for a struct with no fields, which MCP needs as an
 * object.
 */
const parametersOf = (schema: S.Top): S.Top => {
	const encoded = SchemaAST.toEncoded(schema.ast)
	return SchemaAST.isObjects(encoded) &&
		encoded.propertySignatures.length === 0 &&
		encoded.indexSignatures.length === 0
		? Tool.EmptyParams
		: S.toEncoded(schema)
}

const toolsOf = (api: Any, options?: ToolkitOptions): ReadonlyArray<Tool.Any> => {
	const commands = api.exposed.commands.map((name) => {
		const definition = api.model.commands[name]!
		const confirmed = needsConfirmation(options, name)
		return Tool.make(name, {
			description: confirmed
				? `${descriptionOf(definition.inputSchema, `Runs the command ${name}.`)}\n\nNeeds a person's confirmation: answers a proposal (what would be appended); nothing runs until they confirm it.`
				: descriptionOf(definition.inputSchema, `Runs the command ${name}.`),
			parameters: parametersOf(definition.inputSchema),
			success: confirmed ? ProposalAnswer : commandSuccess(definition),
			failure: commandFailure,
			failureMode: "return",
		})
			.annotate(Tool.Readonly, false)
			.annotate(Tool.Destructive, false)
			.annotate(Tool.OpenWorld, false)
	})
	const queries = api.exposed.queries.map((name) => {
		const query = api.model.queries.find((candidate) => candidate.name === name)!
		return Tool.make(name, {
			description: queryDescription(query),
			// The handler takes the decoded parameters, unless they are empty.
			parameters: parametersOf(query.params) === Tool.EmptyParams ? Tool.EmptyParams : query.params,
			success: querySuccess(query),
			failure: PersistedStorageError,
			failureMode: "return",
		})
			.annotate(Tool.Readonly, true)
			.annotate(Tool.Idempotent, true)
			.annotate(Tool.OpenWorld, false)
	})
	return [...commands, ...queries] as ReadonlyArray<Tool.Any>
}

/**
 * The `Api` as a `Toolkit`: one tool per exposed command and query, in the
 * order exposed. Its handlers are `toolkitHandlers(api)`.
 */
export const toToolkit = <A extends Any>(api: A, options?: ToolkitOptions): Toolkit.Toolkit<Tools<A>> =>
	Toolkit.make(...(options?.mode === "catalogue" ? catalogueTools : toolsOf(api, options))) as never

/** The request's HTTP headers, when the call came over HTTP; none otherwise. */
const requestHeaders: Effect.Effect<Headers.Headers> = Effect.map(
	Effect.serviceOption(HttpServerRequest.HttpServerRequest),
	Option.match({ onNone: () => Headers.empty, onSome: (request) => request.headers })
)

/**
 * The handlers of `toToolkit(api)`: each runs its procedure, with the
 * `Api`'s request-context middleware, against the services the `Api` needs.
 */
export const toolkitHandlers = <A extends Any, O extends ToolkitOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<Tool.HandlersFor<Tools<A>>, never, Requirements<A> | ProposalsOf<O>> =>
	(toToolkit(api, options) as unknown as Toolkit.Toolkit<Record<string, Tool.Any>>).toLayer(
		(options?.mode === "catalogue"
			? catalogueHandlers(api, options)
			: Object.fromEntries(
					Object.keys(api.procedures).map((procedure) => [
						procedure,
						(payload: unknown) => runOrPropose(api, options, procedure, payload),
					])
				)) as never
	) as never

/** `Proposals` when `O` asks for confirmation; nothing otherwise. */
export type ProposalsOf<O extends ToolkitOptions> = O extends { readonly confirm: "all" | ReadonlyArray<string> }
	? Proposals
	: never

/** A procedure run with the request's headers, or, for a command needing confirmation, its plan proposed. */
const runOrPropose = (api: Any, options: ToolkitOptions | undefined, procedure: string, payload: unknown) =>
	Effect.flatMap(requestHeaders, (headers) => {
		const request = { procedure, headers, payload }
		const planner = api.planners[procedure]
		if (planner === undefined || !needsConfirmation(options, procedure)) {
			return api.procedures[procedure]!(payload, request)
		}
		return Effect.gen(function* () {
			const plan = yield* planner(payload, request)
			const proposals = yield* Proposals
			const now = yield* Clock.currentTimeMillis
			const proposal: Proposal = {
				id: globalThis.crypto.randomUUID(),
				command: procedure,
				input: payload,
				inputHash: yield* hashOf(payload),
				plan,
				expiresAt: now + PROPOSAL_TTL_MILLIS,
			}
			yield* proposals.put(proposal)
			return { proposal: { id: proposal.id, command: procedure, expiresAt: proposal.expiresAt, plan } }
		})
	})

/**
 * Runs a proposal a person confirmed: takes it from `Proposals` (once,
 * unexpired), checks its input against its hash, and runs its command's
 * procedure with the request's context (the `Actor` is whoever confirms, through
 * the `Api`'s middleware). Not a tool: an app calls it from the person's own
 * request (a button), never from a model.
 */
export const confirm = <A extends Any>(
	api: A,
	id: string,
	request: { readonly headers?: Headers.Headers } = {}
): Effect.Effect<unknown, ProposalNotFound | unknown, Requirements<A> | Proposals> =>
	Effect.gen(function* () {
		const proposals = yield* Proposals
		const taken = yield* proposals.take(id)
		if (Option.isNone(taken)) return yield* new ProposalNotFound({ id })
		const proposal = taken.value
		if ((yield* hashOf(proposal.input)) !== proposal.inputHash) return yield* new ProposalNotFound({ id })
		const procedure = api.procedures[proposal.command]
		if (procedure === undefined) return yield* new ProposalNotFound({ id })
		return yield* procedure(proposal.input, {
			procedure: proposal.command,
			headers: request.headers ?? Headers.empty,
			payload: proposal.input,
		})
	}) as never

// ── catalogue mode ───────────────────────────────────────────────────────────

/** `find_operations`: what the `Api` exposes that matches a query. */
export const FindOperations = Tool.make("find_operations", {
	description:
		"Searches the operations you may call: each one's name, kind (command or query), description and the JSON Schema of its input. Call it before run_operation.",
	parameters: S.Struct({ query: S.String }),
	success: S.Unknown,
	failure: S.Unknown,
	failureMode: "return",
})
	.annotate(Tool.Readonly, true)
	.annotate(Tool.OpenWorld, false)

/** `run_operation`: one operation by name, its input as JSON text. */
export const RunOperation = Tool.make("run_operation", {
	description:
		"Runs one operation find_operations listed, by name, with its input as JSON text matching that operation's schema. A command that needs a person's confirmation answers a proposal instead of running.",
	parameters: S.Struct({ name: S.String, inputJson: S.String }),
	success: S.Unknown,
	failure: S.Unknown,
	failureMode: "return",
}).annotate(Tool.OpenWorld, false)

const catalogueTools: ReadonlyArray<Tool.Any> = [FindOperations, RunOperation]

/** As JSON carries it (an `undefined` field dropped): what an `S.Unknown` result must be to encode. */
const asJson = (value: unknown): unknown => (value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown))

/** How many operations `find_operations` answers at most. */
export const FIND_LIMIT = 8

const wordsOf = (text: string): ReadonlyArray<string> =>
	text
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word.length > 1)

const catalogueHandlers = (api: Any, options: ToolkitOptions | undefined) => {
	const operations = toolsOf(api, options).map((tool) => ({
		name: tool.name,
		kind: api.exposed.commands.includes(tool.name) ? ("command" as const) : ("query" as const),
		description: tool.description ?? "",
		input: Tool.getJsonSchema(tool),
	}))
	return {
		find_operations: ({ query }: { readonly query: string }) =>
			Effect.sync(() => {
				const wanted = wordsOf(query)
				return operations
					.map((operation) => {
						const words = wordsOf(`${operation.name} ${operation.description}`)
						return { operation, score: wanted.filter((word) => words.includes(word)).length }
					})
					.filter(({ score }) => score > 0 || wanted.length === 0)
					.sort((a, b) => b.score - a.score)
					.slice(0, FIND_LIMIT)
					.map(({ operation }) => asJson(operation))
			}),
		run_operation: ({ name, inputJson }: { readonly name: string; readonly inputJson: string }) =>
			Effect.gen(function* () {
				if (!Object.hasOwn(api.procedures, name)) {
					return yield* Effect.fail({ _tag: "UnknownOperation", name })
				}
				const input = yield* Effect.try({
					try: () => (inputJson.trim() === "" ? {} : (JSON.parse(inputJson) as unknown)),
					catch: () => ({ _tag: "InvalidInput", message: "inputJson is not JSON." }),
				})
				const query = api.model.queries.find((candidate) => candidate.name === name)
				// A query's handler takes its decoded parameters (the per-operation tool's own decode).
				const payload =
					query === undefined
						? input
						: yield* S.decodeUnknownEffect(query.params as S.Codec<unknown, unknown>)(input).pipe(
								Effect.mapError((error) => ({ _tag: "InvalidInput", message: String(error) }))
							)
				return asJson(yield* runOrPropose(api, options, name, payload))
			}),
	}
}


/**
 * The `Api`'s tools registered on the `McpServer`, their handlers included:
 * what `McpServer.layerStdio`, `McpServer.layerHttp` or `McpTest.makeClient`
 * take as `registrations`.
 */
export const mcpTools = <A extends Any, O extends ToolkitOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<never, never, McpServer.McpServer | Requirements<A> | ProposalsOf<O>> =>
	McpServer.toolkit(toToolkit(api, options) as unknown as Toolkit.Toolkit<Record<string, Tool.Any>>).pipe(
		Layer.provide(toolkitHandlers(api, options) as unknown as Layer.Layer<never>)
	) as never

/** Where `toMcp` serves the tools unless told otherwise. */
export const defaultMcpPath = "/mcp" as const

/** The MCP protocol revisions `toMcp` accepts unless told otherwise, newest first. */
export const defaultMcpProtocols = [
	McpProtocol.v2026_07_28,
	McpProtocol.v2025_11_25,
	McpProtocol.v2025_06_18,
	McpProtocol.v2025_03_26,
] as const

/** Options of `toMcp`. */
export interface McpOptions {
	/** Where the endpoint is mounted on the host's router; `/mcp` (`defaultMcpPath`) unless given. */
	readonly path?: HttpRouter.PathInput
	/** The server's name, as MCP clients see it; the model's name unless given. */
	readonly name?: string
	/** The server's version, as MCP clients see it; `0.0.0` unless given. */
	readonly version?: string
	/** What the server tells an agent about itself. */
	readonly instructions?: string
	/** The protocol revisions accepted (`defaultMcpProtocols` unless given). */
	readonly protocols?: readonly [McpProtocol.ProtocolAdapter, ...Array<McpProtocol.ProtocolAdapter>]
	/** Browser origins allowed to call (none unless given); a request without `Origin` is always accepted. */
	readonly allowedOrigins?: ReadonlyArray<string>
	/** Confirmation and catalogue mode ({@link ToolkitOptions}). */
	readonly tools?: ToolkitOptions
}

/**
 * The `Api`'s tools as a Streamable HTTP MCP endpoint on a host's
 * `HttpRouter`, at `path` (default `/mcp`): mounted beside `Api.layerHttp` on
 * the same app. The host binds the server and authenticates requests; the
 * request-context middleware sees each request's HTTP headers.
 */
export const toMcp = <A extends Any, O extends McpOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<
	never,
	Cause.IllegalArgumentError,
	HttpRouter.HttpRouter | Requirements<A> | ProposalsOf<NonNullable<O["tools"]>>
> =>
	McpServer.layerHttp({
		name: options?.name ?? api.model.name,
		version: options?.version ?? "0.0.0",
		...(options?.instructions === undefined ? {} : { instructions: options.instructions }),
		...(options?.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
		path: options?.path ?? defaultMcpPath,
		protocols: options?.protocols ?? defaultMcpProtocols,
		registrations: mcpTools(api, options?.tools) as Layer.Layer<never>,
	}) as never
