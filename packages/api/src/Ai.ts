/**
 * The `Api` as tools for agents: one tool per exposed command
 * and query, on `effect/ai`'s `Toolkit`, served over MCP by `McpServer`.
 *
 *     const tools = Api.toToolkit(LibraryApi)          // a Toolkit: LoanBook, LoansOfBook, …
 *     const handlers = Api.layerToolkit(LibraryApi)    // its handlers, run against the store
 *     Api.layerMcp(LibraryApi)                         // an MCP endpoint on a host's HttpRouter
 *
 * A tool is named as its command or query. Its description is the query's
 * `description` followed by its sources and fold printed as Cypher/GQL
 * (`Query.toCypher`), or the command's (the `description`
 * annotation `Command.make` sets on its input schema; what the OpenAPI
 * document shows too).
 *
 * A command's tool takes the command's encoded input and answers with what
 * the command's procedure answers (`ids`, `all`, `appended`,
 * `position`, `reply`); a query's tool takes its parameters and answers with
 * `{ value, position }`. A query's tool is marked read-only; a command's tool
 * only appends, so it is marked neither read-only nor destructive.
 *
 * A failure is the tool's result, not an error of the call: over MCP, a
 * result with `isError: true`, its text the failure as tagged JSON (a refusal
 * is `{ "_tag": "BookOnLoan", "requirement": …, "message": …, "others": […] }`,
 * tagged by the name its requirement gave `refuse`) and its `_meta` classification `{ kind: "failure", tag }`.
 * Arguments that do not match the tool's input schema are refused by the MCP
 * server before the command runs (`invalidInput`); an input its schema then
 * refuses is the core's `InputInvalid`. A defect is an internal error with no detail,
 * its cause logged on the server.
 *
 * The request-context middleware of `Api.withRequestContext` runs for every
 * call, with the HTTP request's headers when the tools are served over HTTP
 * (`layerMcp`) and no headers otherwise.
 *
 * Options ({@link ToolkitOptions}): `confirm` makes a command's tool plan
 * and propose instead of run (`Proposals`; `confirm(api, id)` appends
 * exactly the proposal's plan or nothing, DR-80, and is never a tool);
 * `mode: "catalogue"` gives two tools, `find_operations` and
 * `run_operation`, instead of one per operation. In catalogue mode a failure
 * is the same tagged result, plus `OperationUnknown` for a name the `Api`
 * does not expose.
 *
 * Limit (the same Alchemy states): every caller is listed every exposed
 * tool (no per-caller tool listing). Who may call what is `access` (later).
 *
 * @module
 */
import { Cause, Clock, Context, Effect, Exit, Layer, Option, Predicate, Ref, Schema as S, SchemaAST } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { Headers, HttpServerRequest } from "effect/http"
import {
	AppendConflicted,
	AuthenticationUnavailable,
	ChainRefUnresolved,
	DraftPayloadInvalid,
	InputInvalid,
	StorageBusy,
	StorageUnreachable,
	Unauthenticated,
} from "causalog"
import { PayloadNotCanonical } from "causalog/store"

import {
	commandFailureOf,
	commandSuccess,
	queryDescription,
	querySuccess,
	refusals,
} from "./Rpc.js"

import { internalOf } from "./Internal.js"
import type { Any, Services } from "./Api.js"
import type { WireError } from "./Rpc.js"
import type { Commands } from "causalog"
import type { HttpRouter } from "effect/http"

/**
 * The tool names of an `Api`: its exposed commands and queries.
 *
 * @since 0.1.0
 * @public
 */
export type ToolName<A extends Any> = A["exposed"]["commands"][number] | A["exposed"]["queries"][number]

/**
 * The tools of an `Api`, by name.
 *
 * @since 0.1.0
 * @public
 */
export type Tools<A extends Any> = { readonly [N in ToolName<A>]: Tool.Any }

/**
 * How an `Api` becomes tools (`toToolkit`, `layerToolkit`, `layerMcp`'s `tools`).
 *
 * - `confirm`: the commands a person confirms before they run (`"all"`, or
 *   their names). Their tools don't run: they plan (`CommandDefinition.plan`,
 *   with the request's context) and answer a proposal kept by `Proposals`;
 *   `confirm(api, id)` appends exactly that plan's events or nothing
 *   (DR-80), and is never a tool, so a model can't confirm its own proposal.
 * - `mode`: `"operations"` (one tool per exposed command and query, the
 *   default) or `"catalogue"`: two tools whatever the `Api`'s size,
 *   `find_operations` (search, with each operation's parameter schema) and
 *   `run_operation` (by name, input as JSON text), so a model's tool list
 *   and prompt cache stay the same as the `Api` grows.
 *
 * @since 0.1.0
 * @public
 */
export interface ToolkitOptions {
	readonly confirm?: "all" | ReadonlyArray<string>
	readonly mode?: "operations" | "catalogue"
}

/**
 * A proposal as `Proposals` keeps it: what a tool needing confirmation planned, nothing run.
 *
 * @since 0.1.0
 * @public
 */
export interface Proposal {
	readonly id: string
	readonly command: string
	/** The command's encoded input, exactly what `confirm` runs. */
	readonly input: unknown
	/** What the run would append: `confirm` appends exactly these events, against `plan.at`, or nothing (DR-80). */
	readonly plan: Commands.CommandPlan
	/** Epoch milliseconds after which `confirm` refuses it. */
	readonly expiresAt: number
}

/**
 * `confirm` found no proposal: never made, used up (appended, or refused
 * for good), being confirmed by another call, expired, or of a command the
 * `Api` does not expose.
 *
 * @since 0.1.0
 * @public
 */
export class ProposalNotFound extends S.TaggedError<ProposalNotFound>()("ProposalNotFound", { id: S.String }) {
	override get message(): string {
		return `No proposal ${this.id} to confirm: never made, used up, being confirmed, or expired.`
	}
}

/**
 * `run_operation` was given a name the `Api` does not expose (catalogue mode).
 *
 * @since 0.1.0
 * @public
 */
export class OperationUnknown extends S.TaggedError<OperationUnknown>()("OperationUnknown", { name: S.String }) {
	override get message(): string {
		return `No operation ${this.name}: call find_operations for the names you may run.`
	}
}

/**
 * Where proposals wait for a person (a port: memory here, a table or a KV
 * store in an app). `take` hands a proposal out once, and never after it
 * expired; `confirm` `put`s it back after a failure that does not use it up.
 *
 * @since 0.1.0
 * @public
 */
export class Proposals extends Context.Service<
	Proposals,
	{
		readonly put: (proposal: Proposal) => Effect.Effect<void>
		readonly get: (id: string) => Effect.Effect<Option.Option<Proposal>>
		readonly take: (id: string) => Effect.Effect<Option.Option<Proposal>>
	}
>()("causalog/api/Proposals") {
	/**
	 * Proposals in memory, for one process (tests, a single server). Each
	 * call first drops the expired ones, so a proposal nobody confirms is
	 * kept no longer than {@link PROPOSAL_TTL_MILLIS}.
	 */
	static readonly layerMemory: Layer.Layer<Proposals> = Layer.effect(
		Proposals,
		Effect.gen(function* () {
			const store = yield* Ref.make(new Map<string, Proposal>())
			/** `f` over the map without its expired proposals, which it keeps. */
			const live = <A>(f: (map: Map<string, Proposal>) => readonly [A, Map<string, Proposal>]) =>
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					Ref.modify(store, (map) =>
						f(new Map([...map].filter(([, proposal]) => proposal.expiresAt > now)))
					)
				)
			return Proposals.of({
				put: (proposal) => live((map) => [undefined, map.set(proposal.id, proposal)]),
				get: (id) => live((map) => [Option.fromUndefinedOr(map.get(id)), map]),
				take: (id) =>
					live((map) => {
						const found = Option.fromUndefinedOr(map.get(id))
						map.delete(id)
						return [found, map]
					}),
			})
		})
	)
}

/**
 * How long a proposal can be confirmed.
 *
 * @since 0.1.0
 * @public
 */
export const PROPOSAL_TTL_MILLIS = 30 * 60 * 1000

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
			failure: commandFailureOf(definition),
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
			failure: S.Union([StorageUnreachable, StorageBusy]),
			failureMode: "return",
		})
			.annotate(Tool.Readonly, true)
			.annotate(Tool.Idempotent, true)
			.annotate(Tool.OpenWorld, false)
	})
	return [...commands, ...queries] as ReadonlyArray<Tool.Any>
}

/**
 * The two tools of catalogue mode, by name.
 *
 * @since 0.1.0
 * @public
 */
export type CatalogueTools = Toolkit.ToolsByName<readonly [typeof FindOperations, typeof RunOperation]>

/**
 * The tools `toToolkit(api, options)` has: the catalogue's two in catalogue mode, one per operation otherwise.
 *
 * @since 0.1.0
 * @public
 */
export type ToolsOf<A extends Any, O extends ToolkitOptions> = O extends { readonly mode: "catalogue" }
	? CatalogueTools
	: Tools<A>

/**
 * The `Api` as a `Toolkit`: one tool per exposed command and query, in the
 * order exposed, or `find_operations` and `run_operation` in catalogue mode.
 * Its handlers are `layerToolkit(api, options)`.
 *
 * **Example** (One tool per operation, or the catalogue's two)
 *
 * ```ts
 * import { Api } from "@causalog/api"
 * import { Library, commands, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // ["BookAdded", "MemberRegistered", "LoanBook", "ReturnBook", "LoansOfBook", "LoanReturned", "LoansOfMember", "EverLoaned"]
 * export const names = Object.keys(Api.toToolkit(LibraryApi).tools)
 *
 * // ["find_operations", "run_operation"], however many operations the Api exposes
 * export const catalogue = Object.keys(Api.toToolkit(LibraryApi, { mode: "catalogue" }).tools)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const toToolkit = <A extends Any, O extends ToolkitOptions = {}>(
	api: A,
	options?: O
): Toolkit.Toolkit<ToolsOf<A, O>> =>
	Toolkit.make(...(options?.mode === "catalogue" ? catalogueTools : toolsOf(api, options))) as never

/** The request's HTTP headers, when the call came over HTTP; none otherwise. */
const requestHeaders: Effect.Effect<Headers.Headers> = Effect.map(
	Effect.serviceOption(HttpServerRequest.HttpServerRequest),
	Option.match({ onNone: () => Headers.empty, onSome: (request) => request.headers })
)

/**
 * The handlers of `toToolkit(api, options)`: each runs its procedure, with
 * the `Api`'s request-context middleware, against the services the `Api`
 * needs.
 *
 * **Example** (Running a model's tool call)
 *
 * ```ts
 * import { Effect, Stream } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 * const toolkit = Api.toToolkit(LibraryApi)
 *
 * // What an `effect/ai` chat does with a tool call in the model's answer, by hand.
 * export const program = Effect.gen(function* () {
 *   const tools = yield* toolkit
 *   const results = yield* tools.handle("BookAdded", { title: "Seeing Like a State", isbn: "978-0300078152" })
 *   const [result] = yield* Stream.runCollect(results)
 *   return result?.isFailure // false: the book was added
 * }).pipe(Effect.provide(Api.layerToolkit(LibraryApi)), Effect.provide(Memory.layer(library)))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerToolkit = <A extends Any, O extends ToolkitOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<Tool.HandlersFor<ToolsOf<A, O>>, never, Services<A> | ProposalsOf<O>> =>
	(toToolkit(api, options) as unknown as Toolkit.Toolkit<Record<string, Tool.Any>>).toLayer(
		(options?.mode === "catalogue"
			? catalogueHandlers(api, options)
			: Object.fromEntries(
					Object.keys(internalOf(api).procedures).map((procedure) => [
						procedure,
						(payload: unknown) => runOrPropose(api, options, procedure, payload),
					])
				)) as never
	) as never

/**
 * `Proposals` when `O` asks for confirmation; nothing otherwise.
 *
 * @since 0.1.0
 * @public
 */
export type ProposalsOf<O extends ToolkitOptions> = O extends { readonly confirm: "all" | ReadonlyArray<string> }
	? Proposals
	: never

/** A procedure run with the request's headers, or, for a command needing confirmation, its plan proposed. */
const runOrPropose = (api: Any, options: ToolkitOptions | undefined, procedure: string, payload: unknown) =>
	Effect.flatMap(requestHeaders, (headers) => {
		const request = { procedure, headers, payload }
		const planner = internalOf(api).planners[procedure]
		if (planner === undefined || !needsConfirmation(options, procedure)) {
			return internalOf(api).procedures[procedure]!(payload, request)
		}
		return Effect.gen(function* () {
			const plan = (yield* planner(payload, request)) as Commands.CommandPlan
			const proposals = yield* Proposals
			const now = yield* Clock.currentTimeMillis
			const proposal: Proposal = {
				id: globalThis.crypto.randomUUID(),
				command: procedure,
				input: payload,
				plan,
				expiresAt: now + PROPOSAL_TTL_MILLIS,
			}
			yield* proposals.put(proposal)
			// As JSON carries it, as catalogue mode answers it (the plan's `S.Unknown`).
			return asJson({ proposal: { id: proposal.id, command: procedure, expiresAt: proposal.expiresAt, plan } })
		})
	})

/**
 * How `confirm` fails: no proposal to confirm, a plan that would not append as approved, or a run's refusal.
 *
 * @since 0.1.0
 * @public
 */
export type ConfirmFailure = ProposalNotFound | Commands.PlanChanged | WireError

/**
 * Whether a confirm that ended with `exit` used its proposal up. It did when
 * it appended; when its append had started (`appending`), whatever the
 * failure, since a storage error, a defect or an interrupt may follow a
 * commit, and a second confirm would append the plan again; and when it never
 * can append as approved: a requirement that no longer holds (requirements
 * never read the actor, so only a moved store fails one), or `PlanChanged`
 * `"moved"` (raised by the append itself). A failure known to come before the
 * append leaves the proposal for another confirm until it expires:
 * `PlanChanged` `"events"` (someone else confirmed; the right person may
 * still), a refused credential, an input that no longer decodes, storage out
 * of reach while the run read, a defect or an interrupt before the append.
 */
const usesUp = (exit: Exit.Exit<unknown, unknown>, appending: boolean): boolean =>
	Exit.isSuccess(exit) ||
	appending ||
	Option.match(Cause.findErrorOption(exit.cause), {
		onNone: () => false,
		onSome: (error) =>
			refusals.isRefusal(error) ||
			(Predicate.isTagged(error, "PlanChanged") && (error as Commands.PlanChanged).reason === "moved"),
	})

/**
 * Appends a proposal a person confirmed, exactly as proposed or not at all
 * (DR-80). It takes the proposal from `Proposals` (unexpired, and not to
 * another confirm meanwhile) and runs its plan (`CommandDefinition.runPlan`)
 * with the request's context, through the `Api`'s middleware: the run must
 * draft the plan's events field for field (a handler-set `occurredAt`
 * included), as whoever confirms, and appends against `plan.at`. So a
 * confirm whose actor would draft other events (the plan was made as someone
 * else) or after the store moved under the plan's reads fails with
 * `PlanChanged` and appends nothing.
 *
 * The proposal is used up when it appends, when its append started and then
 * failed (it may have committed), and when it never can append (`PlanChanged`
 * `"moved"`, a refusal). Only a failure known to come before the
 * append puts it back, to be confirmed again until it expires.
 *
 * Not a tool: an app calls it from the person's own request (a button),
 * never from a model. It succeeds with what the command's procedure answers.
 *
 * **Example** (A loan an agent proposed, confirmed by a person)
 *
 * ```ts
 * import { Api } from "@causalog/api"
 * import { Library, commands, queries } from "./library.js"
 *
 * // An agent's `LoanBook` tool proposes a loan; nothing is lent until a person confirms it.
 * export const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 * export const tools = Api.toToolkit(LibraryApi, { confirm: ["LoanBook"] })
 *
 * // The person's own request (a button), never a tool: appends the proposal's plan, or nothing.
 * // Needs the store, and the `Proposals` the tool put the proposal in (`Api.Proposals.layerMemory`
 * // for one process), both from the caller.
 * export const confirmLoan = (proposalId: string) => Api.confirm(LibraryApi, proposalId)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const confirm = <A extends Any>(
	api: A,
	id: string,
	request: { readonly headers?: Headers.Input } = {}
): Effect.Effect<unknown, ConfirmFailure, Services<A> | Proposals> =>
	Effect.gen(function* () {
		const proposals = yield* Proposals
		const taken = yield* proposals.take(id)
		if (Option.isNone(taken)) return yield* new ProposalNotFound({ id })
		const proposal = taken.value
		const runner = internalOf(api).planRunners[proposal.command]
		if (runner === undefined) return yield* new ProposalNotFound({ id })
		const appending = yield* Ref.make(false)
		return yield* runner(
			{ input: proposal.input, plan: proposal.plan, onAppend: Ref.set(appending, true) },
			{ procedure: proposal.command, headers: Headers.fromInput(request.headers), payload: proposal.input }
		).pipe(
			Effect.onExit((exit) =>
				Effect.flatMap(Ref.get(appending), (started) =>
					usesUp(exit, started) ? Effect.void : proposals.put(proposal)
				)
			)
		)
	}) as never

// ── catalogue mode ───────────────────────────────────────────────────────────

/** `find_operations`: what the `Api` exposes that matches a query. */
export const FindOperations = Tool.make("find_operations", {
	description:
		"Searches the operations you may call: each one's name, kind (command or query), description and the JSON Schema of its input. Call it before run_operation.",
	parameters: S.Struct({ query: S.String }),
	success: S.Unknown,
	failure: S.Never,
	failureMode: "return",
})
	.annotate(Tool.Readonly, true)
	.annotate(Tool.OpenWorld, false)

/**
 * How `run_operation` fails, as the per-operation tools do (the error
 * catalogue's tags, encoded as tagged JSON), plus `OperationUnknown`.
 */
export const runOperationFailure: S.Union<
	readonly [
		typeof InputInvalid,
		typeof AppendConflicted,
		typeof DraftPayloadInvalid,
		typeof ChainRefUnresolved,
		typeof PayloadNotCanonical,
		typeof StorageUnreachable,
		typeof StorageBusy,
		typeof Unauthenticated,
		typeof AuthenticationUnavailable,
		typeof OperationUnknown,
		typeof refusals.AnyRefusal,
	]
> = S.Union([
	InputInvalid,
	AppendConflicted,
	DraftPayloadInvalid,
	ChainRefUnresolved,
	PayloadNotCanonical,
	StorageUnreachable,
	StorageBusy,
	Unauthenticated,
	AuthenticationUnavailable,
	OperationUnknown,
	// Last: any refusal, whatever the operation's name.
	refusals.AnyRefusal,
])

/** `run_operation`: one operation by name, its input as JSON text. */
export const RunOperation = Tool.make("run_operation", {
	description:
		"Runs one operation find_operations listed, by name, with its input as JSON text matching that operation's schema. A command that needs a person's confirmation answers a proposal instead of running.",
	parameters: S.Struct({ name: S.String, inputJson: S.String }),
	success: S.Unknown,
	failure: runOperationFailure,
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
				if (!Object.hasOwn(internalOf(api).procedures, name)) return yield* new OperationUnknown({ name })
				const input = yield* Effect.try({
					try: () => (inputJson.trim() === "" ? {} : (JSON.parse(inputJson) as unknown)),
					catch: () => new InputInvalid({ message: "inputJson is not JSON.", path: [] }),
				})
				const query = api.model.queries.find((candidate) => candidate.name === name)
				// A query's handler takes its decoded parameters (the per-operation tool's own decode).
				const payload =
					query === undefined
						? input
						: yield* S.decodeUnknownEffect(query.params as S.Codec<unknown, unknown>)(input).pipe(
								Effect.mapError((error) => InputInvalid.fromSchemaError(error, { query: name }, query.params))
							)
				// A failure is one of `runOperationFailure`'s tags, which the tool encodes.
				return asJson(yield* runOrPropose(api, options, name, payload))
			}),
	}
}


/**
 * The `Api`'s tools registered on the `McpServer`, their handlers included:
 * what `McpServer.layerStdio`, `McpServer.layerHttp` or `McpTest.makeClient`
 * take as `registrations` (`McpServer.toolkit` of `toToolkit`, with `layerToolkit`).
 */
export const mcpTools = <A extends Any, O extends ToolkitOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<never, never, McpServer.McpServer | Services<A> | ProposalsOf<O>> =>
	McpServer.toolkit(toToolkit(api, options) as unknown as Toolkit.Toolkit<Record<string, Tool.Any>>).pipe(
		Layer.provide(layerToolkit(api, options) as unknown as Layer.Layer<never>)
	) as never

/**
 * Where `layerMcp` serves the tools unless told otherwise.
 *
 * @since 0.1.0
 * @public
 */
export const mcpPath = "/mcp" as const

/** The MCP protocol revisions `layerMcp` accepts unless told otherwise, newest first. */
export const defaultMcpProtocols = [
	McpProtocol.v2026_07_28,
	McpProtocol.v2025_11_25,
	McpProtocol.v2025_06_18,
	McpProtocol.v2025_03_26,
] as const

/**
 * Options of `layerMcp`.
 *
 * @since 0.1.0
 * @public
 */
export interface McpOptions {
	/** Where the endpoint is mounted on the host's router; `/mcp` (`mcpPath`) unless given. */
	readonly path?: HttpRouter.PathInput
	/** The server's name, as MCP clients see it; the model's name unless given. */
	readonly name?: string
	/** The server's version, as MCP clients see it; `0.0.0` unless given. */
	readonly version?: string
	/** What the server tells an agent about itself. */
	readonly instructions?: string
	/** The protocol revisions accepted; every revision from 2025-03-26 to 2026-07-28 unless given. */
	readonly protocols?: readonly [McpProtocol.ProtocolAdapter, ...Array<McpProtocol.ProtocolAdapter>]
	/** Browser origins allowed to call (none unless given); a request without `Origin` is always accepted. */
	readonly allowedOrigins?: ReadonlyArray<string>
	/** Confirmation and catalogue mode ({@link ToolkitOptions}). */
	readonly tools?: ToolkitOptions
}

/**
 * The `Api`'s tools as a Streamable HTTP MCP endpoint on a host's
 * `HttpRouter`, at `path` (default `/mcp`): mounted beside `Api.layerHttp` and `Api.layerRpc` on
 * the same app. The host binds the server and authenticates requests; the
 * request-context middleware sees each request's HTTP headers.
 *
 * **Example** (MCP beside the RPC group, a person confirming loans)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { HttpRouter } from "effect/http"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 * const Mcp = Api.layerMcp(LibraryApi, {
 *   instructions: "The library's catalogue and loans. A loan waits for a librarian's confirmation.",
 *   tools: { confirm: ["LoanBook"] },
 * })
 *
 * // The tools at `/mcp` and the RPC group at `/rpc`, over one store and one set of proposals.
 * export const handler = HttpRouter.toWebHandler(
 *   Layer.mergeAll(Mcp, Api.layerRpc(LibraryApi)).pipe(Layer.provide([Memory.layer(library), Api.Proposals.layerMemory]))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerMcp = <A extends Any, O extends McpOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<
	never,
	Cause.IllegalArgumentError,
	HttpRouter.HttpRouter | Services<A> | ProposalsOf<NonNullable<O["tools"]>>
> =>
	McpServer.layerHttp({
		name: options?.name ?? api.model.name,
		version: options?.version ?? "0.0.0",
		...(options?.instructions === undefined ? {} : { instructions: options.instructions }),
		...(options?.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
		path: options?.path ?? mcpPath,
		protocols: options?.protocols ?? defaultMcpProtocols,
		registrations: mcpTools(api, options?.tools) as Layer.Layer<never>,
	}) as never
