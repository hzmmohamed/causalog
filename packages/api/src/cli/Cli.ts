/**
 * The `causalog` command-line tool: a served `Api`, over
 * its plain HTTP surface (`Api.layerHttp`), from a terminal or a script.
 *
 *     causalog describe                                   the commands and queries, from /openapi.json
 *     causalog run <Command> --input '<json>'             POST /commands/<Command>
 *     causalog run <Command> --<field> <value> …          the same, a flag per input field, named as the field is
 *                                                         written (from /openapi.json)
 *     causalog query <Query> --params '<json>'            POST /queries/<Query>
 *     causalog watch <Query> --params '<json>'            GET /queries/<Query>/watch: one JSON answer per line
 *     causalog inspect <module> <Query>                   the query's sources as a GQL pattern (`Query.toCypher`)
 *     causalog inspect <module> <Query> --params '<json>' and the events it folded, at the answer's position
 *     causalog inspect <module> --footprints              the footprint report of the model's commands
 *     causalog inspect <module> --verify                  `Verify.model`'s counterexamples, as Mermaid DAGs
 *     causalog migrate <module> [--manifest <file>]       the deploy gate, the store's layout applied to DATABASE_URL,
 *                                                         the new manifest kept (at DEPLOYED_MANIFEST without the flag)
 *     causalog backfill <module> [--timeout] [--drop-old] the declared projectors and warm queries filled to the head
 *     causalog manifest <module>                          this build's deployment manifest, as JSON (no database)
 *
 * `inspect` reads no server: it imports the model module given by path
 * (a module exporting one `Model`, and optionally `verify`, the options
 * `Verify.model` runs it with). With `--params` it reads the store `main` is
 * given (`MainOptions.store`).
 *
 * `migrate`, `backfill` and `manifest` deploy to Postgres without Alchemy: they
 * import the model module as `inspect` does, and read its `deploy` export
 * (`{ store, projectors, warm: { schema } }`, each optional). The Postgres
 * packages are optional peers, imported only by these (`MainOptions.importPackage`).
 *
 * Where the `Api` is served: `--url <url>`, else the `url` output of a stack's
 * outputs file (`--outputs <file>`, read as JSON: no Alchemy here, DR-09), else
 * `CAUSALOG_URL`. `--token` (or `CAUSALOG_TOKEN`) is sent as `Authorization: Bearer <token>`.
 *
 * Exit codes: 0 success; 2 a refusal (an error with a `requirement`: its tag and
 * message on standard error); 1 any other error.
 *
 * Its own entry (`@causalog/api/cli`) so that a server importing
 * `@causalog/api` does not load `effect/cli`.
 *
 * @module
 */
import { Console, Effect, FileSystem, Layer, Option, Path, Schema as S, Sink, Stdio, Stream, Terminal } from "effect"
import { Argument, CliConfig, Command, Flag, GlobalFlag } from "effect/cli"
import { ChildProcessSpawner } from "effect/process"
import { EventStore, Model, Queries } from "causalog"
import { Footprint } from "causalog/store"
import { EventStoreReader } from "causalog/store"
import { readerOf } from "causalog/store/authoring"
import type { Verify } from "@causalog/testing"

import { deployCommands } from "./Deploy.js"
import { fail, Failure, messageOf } from "./Failure.js"

/**
 * What the tool reaches outside itself: the network, the environment, files.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MainOptions {
	/** The `fetch` to call: the global one unless given (a test's `Api.toWebHandler(…).fetch`). */
	readonly fetch?: typeof globalThis.fetch
	/** The environment variables (`CAUSALOG_URL`, `CAUSALOG_TOKEN`): `process.env` unless given. */
	readonly env?: Readonly<Record<string, string | undefined>>
	/** Reads a file as text (`--outputs`): `node:fs` unless given. */
	readonly readFile?: (path: string) => Promise<string>
	/**
	 * The store `inspect <module> <Query> --params` reads the folded events
	 * from: a Layer providing `EventStore` (a test's memory store, seeded). The
	 * `causalog` bin gives none, so there `--params` fails.
	 */
	readonly store?: Layer.Layer<EventStore, unknown>
	/**
	 * Imports a package by name: the Postgres packages `migrate`, `backfill` and `manifest` read (`@causalog/postgres`,
	 * `@effect/sql-pg`, `@causalog/projection-postgres`, `@causalog/projection-hosting`), which are your project's.
	 * `import(name)` unless given; a package it fails to import is named, with the command to install it.
	 */
	readonly importPackage?: (name: string) => Promise<unknown>
}

/** An error the `Api` answered with (tagged JSON), as a failure; one that names its `requirement` is a refusal. */
const answeredError = (status: number, body: unknown): Failure => {
	const error = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
	const tag = typeof error["_tag"] === "string" ? error["_tag"] : undefined
	const message = typeof error["message"] === "string" ? error["message"] : undefined
	if (tag !== undefined && typeof error["requirement"] === "string" && Array.isArray(error["others"])) {
		const requirement = ` (${error["requirement"]})`
		return new Failure({
			message: `refused: ${tag}${requirement}${message === undefined ? "" : `: ${message}`}`,
			exitCode: 2,
		})
	}
	if (tag !== undefined) return new Failure({ message: `${tag}${message === undefined ? "" : `: ${message}`}`, exitCode: 1 })
	return new Failure({
		message: `HTTP ${status}${body === undefined ? "" : `: ${typeof body === "string" ? body : JSON.stringify(body)}`}`,
		exitCode: 1,
	})
}

/** A JSON value given on the command line, `{}` when absent. */
const parseJson = (flag: string, text: Option.Option<string>) =>
	Option.match(text, {
		onNone: () => Effect.succeed<unknown>({}),
		onSome: (text) =>
			Effect.try({
				try: () => JSON.parse(text) as unknown,
				catch: () => new Failure({ message: `--${flag} is not JSON: ${text}`, exitCode: 1 }),
			}),
	})

/**
 * The URL a stack's outputs give: the string under a `url` key, at the top
 * level (`{ "url": … }`, what `alchemy.run.ts` returns) or nested (the
 * nearest level holding one, which must hold exactly one).
 *
 * **Example** (The URL a stack's outputs give)
 *
 * ```ts
 * import { urlFromOutputs } from "@causalog/api/cli"
 *
 * // "https://library.example": the one `url`, at the nearest level holding one
 * export const url = urlFromOutputs({ api: { url: "https://library.example", name: "library" } })
 *
 * // undefined: two URLs at one level, so none is chosen
 * export const neither = urlFromOutputs({ api: { url: "https://a.example" }, admin: { url: "https://b.example" } })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const urlFromOutputs = (outputs: unknown): string | undefined => {
	let level: Array<unknown> = [outputs]
	while (level.length > 0) {
		const found = new Set<string>()
		const next: Array<unknown> = []
		for (const node of level) {
			if (typeof node !== "object" || node === null) continue
			for (const [key, value] of Object.entries(node)) {
				if (key === "url" && typeof value === "string") found.add(value)
				else if (typeof value === "object" && value !== null) next.push(value)
			}
		}
		if (found.size === 1) return [...found][0]
		if (found.size > 1) return undefined
		level = next
	}
	return undefined
}

// --- Flags shared by every subcommand ---

const target = {
	url: Flag.String("url").pipe(
		Flag.withDescription("The URL the Api is served at (else --outputs, else CAUSALOG_URL)."),
		Flag.optional
	),
	outputs: Flag.String("outputs").pipe(
		Flag.withDescription("A stack's outputs (JSON): its `url` is where the Api is served."),
		Flag.optional
	),
	token: Flag.String("token").pipe(
		Flag.withDescription("Sent as `Authorization: Bearer <token>` (else CAUSALOG_TOKEN)."),
		Flag.optional
	),
}

interface Target {
	readonly url: Option.Option<string>
	readonly outputs: Option.Option<string>
	readonly token: Option.Option<string>
}

/** A connection to the served `Api`: its base URL and a `fetch` with the token's header. */
interface Connection {
	readonly baseUrl: string
	readonly request: (path: string, init?: RequestInit) => Effect.Effect<Response, Failure>
}

const connect = (options: MainOptions, flags: Target): Effect.Effect<Connection, Failure> =>
	Effect.gen(function* () {
		const env = options.env ?? process.env
		const fromOutputs = Option.match(flags.outputs, {
			onNone: () => Effect.succeed<string | undefined>(undefined),
			onSome: (file) =>
				Effect.gen(function* () {
					const read = options.readFile ?? (async (path: string) => (await import("node:fs/promises")).readFile(path, "utf8"))
					const text = yield* Effect.tryPromise({
						try: () => read(file),
						catch: () => new Failure({ message: `--outputs: cannot read ${file}`, exitCode: 1 }),
					})
					const json = yield* Effect.try({
						try: () => JSON.parse(text) as unknown,
						catch: () => new Failure({ message: `--outputs: ${file} is not JSON`, exitCode: 1 }),
					})
					const url = urlFromOutputs(json)
					if (url === undefined) return yield* fail(`--outputs: ${file} has no single \`url\` output`)
					return url
				}),
		})
		const url = Option.isSome(flags.url) ? flags.url.value : ((yield* fromOutputs) ?? env["CAUSALOG_URL"])
		if (url === undefined || url === "") return yield* fail("No URL: pass --url, --outputs <file>, or set CAUSALOG_URL.")
		const baseUrl = url.replace(/\/+$/, "")
		const token = Option.getOrUndefined(flags.token) ?? env["CAUSALOG_TOKEN"]
		const fetch = options.fetch ?? globalThis.fetch
		return {
			baseUrl,
			request: (path, init) =>
				Effect.tryPromise({
					try: (signal) => {
						const headers = new Headers(init?.headers)
						if (token !== undefined && token !== "") headers.set("authorization", `Bearer ${token}`)
						return fetch(`${baseUrl}${path}`, { ...init, headers, signal })
					},
					catch: (cause) =>
						new Failure({
							message: `Cannot reach ${baseUrl}: ${cause instanceof Error ? cause.message : String(cause)}`,
							exitCode: 1,
						}),
				}),
		}
	})

/** The body of a response as JSON (`undefined` when empty; the text when not JSON). */
const bodyOf = (response: Response) =>
	Effect.map(
		Effect.tryPromise({
			try: () => response.text(),
			catch: () => new Failure({ message: "The response could not be read.", exitCode: 1 }),
		}),
		(text): unknown => {
			if (text.trim() === "") return undefined
			try {
				return JSON.parse(text) as unknown
			} catch {
				return text
			}
		}
	)

/** POSTs `body` as JSON to `path` and prints the answer; an error answer is a failure. */
const post = (connection: Connection, path: string, body: unknown) =>
	Effect.gen(function* () {
		const response = yield* connection.request(path, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify(body),
		})
		const answer = yield* bodyOf(response)
		if (!response.ok) return yield* Effect.fail(answeredError(response.status, answer))
		yield* Console.log(JSON.stringify(answer, null, 2))
	})

// --- describe ---

type Json = Record<string, any>

/** Follows a `$ref` into the document's components. */
const resolveRef = (document: Json, schema: Json | undefined): Json | undefined =>
	schema !== undefined && typeof schema["$ref"] === "string"
		? resolveRef(
				document,
				(schema["$ref"] as string)
					.split("/")
					.slice(1)
					.reduce((node: Json | undefined, key: string) => node?.[key], document)
			)
		: schema

/** An operation's input fields, from its request body's schema: `title, member?`. */
const fieldsOf = (document: Json, operation: Json): string => {
	const schema = inputSchemaOf(document, operation)
	const properties = schema?.["properties"]
	if (typeof properties !== "object" || properties === null) return ""
	const required = new Set<string>(Array.isArray(schema?.["required"]) ? schema["required"] : [])
	return Object.keys(properties)
		.map((name) => (required.has(name) ? name : `${name}?`))
		.join(", ")
}

/** An operation's request body schema, its `$ref` followed. */
const inputSchemaOf = (document: Json, operation: Json): Json | undefined =>
	resolveRef(document, operation["requestBody"]?.content?.["application/json"]?.schema)

/** The shapes a field's schema allows: its `anyOf`/`oneOf` branches (their `$ref`s followed), or itself. */
const branchesOf = (document: Json, schema: Json | undefined): ReadonlyArray<Json> => {
	const resolved = resolveRef(document, schema)
	if (resolved === undefined) return []
	const union = resolved["anyOf"] ?? resolved["oneOf"]
	if (Array.isArray(union)) return union.flatMap((branch: Json) => branchesOf(document, branch))
	// OpenAPI 3.1 may write a nullable type as `type: ["number", "null"]`.
	if (Array.isArray(resolved["type"])) return resolved["type"].map((type: string) => ({ ...resolved, type }))
	return [resolved]
}

/** A number as a person writes one: decimal, a sign, a fraction, an exponent (not `0x10`, not empty). */
const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/**
 * A field flag's value as its schema types it, through every shape Effect writes in OpenAPI: a number (`S.Number`
 * is an `anyOf` of a number and the strings `Infinity`, `-Infinity`, `NaN`), an integer or a boolean is parsed from
 * its text, an object or an array from JSON, `null` is null where the field is nullable (an `anyOf` with a null
 * branch); anything else (a string, an id) is sent as written.
 */
const fieldValue = (name: string, text: string, branches: ReadonlyArray<Json>): Effect.Effect<unknown, Failure> => {
	const types = new Set(branches.map((branch) => branch["type"]))
	const enums = branches.flatMap((branch) => (Array.isArray(branch["enum"]) ? branch["enum"] : []))
	// A string the schema takes as written: a plain string branch, or one of a branch's enum values.
	const asText =
		branches.some((branch) => branch["type"] === "string" && !Array.isArray(branch["enum"])) || enums.includes(text)
	if (types.has("null") && text === "null") return Effect.succeed(null)
	if (types.has("number") || types.has("integer")) {
		const value = Number(text)
		if (decimal.test(text.trim()) && Number.isFinite(value) && (types.has("number") || Number.isInteger(value)))
			return Effect.succeed(value)
		if (asText) return Effect.succeed(text)
		return fail(`--${name} is not ${types.has("number") ? "a number" : "an integer"}: ${text}`)
	}
	if (types.has("boolean")) {
		if (text === "true" || text === "false") return Effect.succeed(text === "true")
		if (asText) return Effect.succeed(text)
		return fail(`--${name} is not true or false: ${text}`)
	}
	if (types.has("object") || types.has("array")) {
		const parsed = Effect.try({
			try: () => JSON.parse(text) as unknown,
			catch: () => new Failure({ message: `--${name} is not JSON: ${text}`, exitCode: 1 }),
		})
		// A union with a string (`S.Union([S.Array(S.Number), S.String])`): JSON when it reads as an object or an
		// array, else the text as written.
		if (!asText) return parsed
		return parsed.pipe(
			Effect.map((value) => (typeof value === "object" && value !== null ? value : text)),
			Effect.orElseSucceed(() => text)
		)
	}
	return Effect.succeed(text)
}

/**
 * The input of `run <name> --<field> <value> …`: each flag a field of the command's request body, from the Api's
 * OpenAPI document. A flag that names no field fails, naming the command's fields.
 */
const inputFromFields = (connection: Connection, name: string, fields: ReadonlyArray<readonly [string, string]>) =>
	Effect.gen(function* () {
		const response = yield* connection.request("/openapi.json", { headers: { accept: "application/json" } })
		const document = yield* bodyOf(response)
		if (!response.ok || typeof document !== "object" || document === null) {
			return yield* Effect.fail(answeredError(response.status, document))
		}
		const operation = ((document as Json)["paths"]?.[`/commands/${name}`] as Json | undefined)?.["post"] as Json | undefined
		if (operation === undefined) return yield* fail(`The Api has no command ${name}: \`causalog describe\` lists its commands.`)
		const properties = (inputSchemaOf(document as Json, operation)?.["properties"] ?? {}) as Json
		const known = Object.keys(properties)
		const input: Record<string, unknown> = {}
		for (const [field, text] of fields) {
			if (!Object.hasOwn(properties, field)) {
				return yield* fail(
					`${name} has no input field ${field}; its fields: ${known.length === 0 ? "none" : known.map((known) => `--${known}`).join(", ")}.`
				)
			}
			if (Object.hasOwn(input, field)) return yield* fail(`--${field} is given twice.`)
			input[field] = yield* fieldValue(field, text, branchesOf(document as Json, properties[field] as Json))
		}
		return input
	})

/** The commands and queries of an OpenAPI document of an `Api` (`Api.openApi`): name, input fields, description. */
const describeDocument = (document: Json): string => {
	const sections = { commands: [] as Array<string>, queries: [] as Array<string> }
	for (const [path, item] of Object.entries((document["paths"] ?? {}) as Json)) {
		const match = /^\/(commands|queries)\/([^/]+)$/.exec(path)
		const operation = (item as Json)["post"] as Json | undefined
		if (match === null || operation === undefined) continue
		const [, group, name] = match as unknown as [string, "commands" | "queries", string]
		const description = operation["description"] as string | undefined
		sections[group].push(
			`  ${name}(${fieldsOf(document, operation)})${description === undefined ? "" : `\n      ${description}`}`
		)
	}
	const title = (document["info"] as Json | undefined)?.["title"] as string | undefined
	return [
		...(title === undefined ? [] : [title, ""]),
		"Commands (causalog run <Command> --<field> <value> …, or --input '<json>')",
		...(sections.commands.length === 0 ? ["  (none)"] : sections.commands),
		"",
		"Queries (causalog query|watch <Query> --params '<json>')",
		...(sections.queries.length === 0 ? ["  (none)"] : sections.queries),
	].join("\n")
}

// --- watch ---

/** One Server-Sent Event: its `event` name (`message` unless given) and its data lines joined. */
interface ServerSentEvent {
	readonly event: string
	readonly data: string
}

/** The events of a `text/event-stream` body (comments and `id:`/`retry:` fields are dropped). */
const serverSentEvents = (body: ReadableStream<Uint8Array>): Stream.Stream<ServerSentEvent, Failure> =>
	Stream.fromReadableStream({
		evaluate: () => body,
		onError: () => new Failure({ message: "The stream of answers broke off.", exitCode: 1 }),
	}).pipe(
		Stream.decodeText,
		Stream.mapAccum(
			() => "",
			(buffer, chunk: string) => {
				const text = (buffer + chunk).replace(/\r\n?/g, "\n")
				const blocks = text.split("\n\n")
				const rest = blocks.pop()!
				const events = blocks.flatMap((block): Array<ServerSentEvent> => {
					let event = "message"
					const data: Array<string> = []
					for (const line of block.split("\n")) {
						if (line === "" || line.startsWith(":")) continue
						const colon = line.indexOf(":")
						const field = colon === -1 ? line : line.slice(0, colon)
						const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "")
						if (field === "event") event = value
						else if (field === "data") data.push(value)
					}
					return data.length === 0 ? [] : [{ event, data: data.join("\n") }]
				})
				return [rest, events] as const
			}
		)
	)

const watch = (connection: Connection, query: string, params: unknown) =>
	Effect.gen(function* () {
		const search = new URLSearchParams({ params: JSON.stringify(params) })
		const response = yield* connection.request(`/queries/${encodeURIComponent(query)}/watch?${search}`, {
			headers: { accept: "text/event-stream" },
		})
		if (!response.ok || response.body === null) {
			return yield* Effect.fail(answeredError(response.status, yield* bodyOf(response)))
		}
		yield* serverSentEvents(response.body).pipe(
			Stream.runForEach((event) => {
				if (event.event === "message") return Console.log(event.data)
				let error: unknown = event.data
				try {
					error = JSON.parse(event.data)
				} catch {
					// not JSON: reported as text
				}
				return Effect.fail(answeredError(200, error))
			})
		)
	})

// --- inspect ---

/** JSON when it encodes, else the value's text. */
const showValue = (value: unknown): string => {
	try {
		return JSON.stringify(value) ?? String(value)
	} catch {
		return String(value)
	}
}

/**
 * A query's answer as the Api answers it (DR-77): encoded by the query's
 * answer schema when it has one (an `Option` as `null` or the value), else
 * as it is.
 */
const encodeAnswer = (query: { readonly answer?: S.Top }, value: unknown) =>
	query.answer === undefined
		? Effect.succeed(value)
		: S.encodeUnknownEffect(S.toCodecJson(query.answer as S.Codec<unknown, unknown>))(value)

/**
 * A model module, loaded: its one `Model`, its `verify` export (`Verify.model`'s options) if it has one, and its
 * `deploy` export as it is (what the deploy commands read).
 */
interface ModelModule {
	readonly model: Model.Model
	readonly verify: object | undefined
	readonly deploy: unknown
}

const isModel = (value: unknown): value is Model.Model =>
	typeof value === "object" && value !== null && (value as { readonly _tag?: unknown })["_tag"] === "Model"

/**
 * Imports the module at `file` (resolved from the working directory) and
 * finds its model: the default export if it is a `Model`, else the one
 * export that is.
 */
const loadModule = (file: string): Effect.Effect<ModelModule, Failure> =>
	Effect.gen(function* () {
		const { pathToFileURL } = yield* Effect.promise(() => import("node:url"))
		const { resolve } = yield* Effect.promise(() => import("node:path"))
		const exports = yield* Effect.tryPromise({
			try: () => import(/* @vite-ignore */ pathToFileURL(resolve(file)).href) as Promise<Record<string, unknown>>,
			catch: (cause) => new Failure({ message: `Cannot load ${file}: ${messageOf(cause)}`, exitCode: 1 }),
		})
		const named = Object.entries(exports).filter((entry): entry is [string, Model.Model] => isModel(entry[1]))
		const models = isModel(exports["default"]) ? [exports["default"]] : [...new Set(named.map(([, model]) => model))]
		if (models.length !== 1) {
			return yield* fail(
				models.length === 0
					? `${file} exports no Model.`
					: `${file} exports ${models.length} Models (${named.map(([name]) => name).join(", ")}): export the one to inspect as default.`
			)
		}
		const verify = exports["verify"]
		return {
			model: models[0]!,
			verify: typeof verify === "object" && verify !== null ? verify : undefined,
			deploy: exports["deploy"],
		}
	})

/** The query of `model` named `name`. */
const queryOf = (model: Model.Model, name: string) => {
	const query = model.queries.find((query) => query.name === name)
	return query === undefined
		? fail(`${model.name} has no query ${name}; its queries: ${model.queries.map((query) => query.name).join(", ") || "none"}.`)
		: Effect.succeed(query)
}

/**
 * A query's sources as a GQL pattern; with `params`, also its answer, its
 * position and the events it folded there (one line each: id, tag, backlinks),
 * read from `store`.
 */
const inspectQuery = (
	model: Model.Model,
	name: string,
	params: Option.Option<string>,
	store: Layer.Layer<EventStore, unknown> | undefined
) =>
	Effect.gen(function* () {
		const query = yield* queryOf(model, name)
		const pattern = Model.kit(model.events).Query.toCypher(query as never)
		if (Option.isNone(params)) return yield* Console.log(pattern)
		const json = yield* parseJson("params", params)
		const values = yield* Effect.mapError(
			S.decodeUnknownEffect(S.toCodecJson(query.params as S.Codec<unknown>))(json),
			(error) => new Failure({ message: `--params do not decode: ${error.message}`, exitCode: 1 })
		)
		if (store === undefined) {
			return yield* fail(
				"inspect --params reads a store, and none was given: run it from a program, as main(args, { store })."
			)
		}
		const lines = yield* Effect.gen(function* () {
			const eventStore = yield* EventStore
			const answer = yield* Queries.run(query as never, values as never).pipe(
				Effect.provideService(EventStoreReader, readerOf(eventStore))
			)
			const value = yield* encodeAnswer(query, answer.value)
			const folded = yield* Stream.runCollect(
				eventStore.query(query.sources(values as never), { upTo: answer.position })
			)
			return [
				pattern,
				"",
				`params    ${showValue(json)}`,
				`answer    ${showValue(value)}`,
				`position  ${answer.position}`,
				`folded    ${folded.length} ${folded.length === 1 ? "event" : "events"}`,
				...folded.map((event) => {
					const backlinks = Object.entries(event.backlinks).map(
						([role, ids]) => `${role}=${typeof ids === "string" ? ids : (ids as ReadonlyArray<string>).join(",")}`
					)
					return `  ${event.id}  ${event.tag}${backlinks.length === 0 ? "" : `  ${backlinks.join(" ")}`}`
				}),
			]
		}).pipe(
			Effect.provide(store),
			Effect.mapError((cause) => new Failure({ message: `inspect: the store failed: ${messageOf(cause)}`, exitCode: 1 }))
		)
		yield* Console.log(lines.join("\n"))
	})

/** The keys an options group takes, each listed once: a missing or an extra key fails the build. */
type GroupKeys<T> = { readonly [K in keyof Required<NonNullable<T>>]: true }

/** A key whose value is an object the CLI does not look into, and why: an explicit opt-out. */
interface Opaque {
	readonly opaque: string
}

/**
 * How `unknownVerifyKeys` checks the value of a `Verify.ModelOptions` key, by its type. A key that cannot hold
 * an object (a number, a string, an array, a function) is a `"value"`. A key that can is a group, and must say
 * how: `keys`, the keys it takes; `each`, for a record by name (`queries`, `inputs`), the keys each entry
 * takes; or `opaque`, not looked into, with the reason. So a group Verify adds fails the build here until
 * it gets one of these.
 */
type Shape<T> = [Exclude<NonNullable<T>, string | number | boolean | ReadonlyArray<unknown> | ((...args: never) => unknown)>] extends [
	infer O,
]
	? [O] extends [never]
		? "value"
		: string extends keyof O
			? { readonly each: GroupKeys<O[string & keyof O]> } | Opaque
			: { readonly keys: GroupKeys<O> } | Opaque
	: never

/**
 * Every key `Verify.model` takes, and how its value is checked. `satisfies` keeps the table in step with
 * `Verify.ModelOptions`: a key added there or removed, a key added to a group, or a new group without its
 * keys, fails the api typecheck.
 */
const verifyShape = {
	setup: { opaque: "an Effect" },
	footprintSetup: { opaque: "an Effect" },
	actor: { opaque: "an actor value, from Actor" },
	inputs: { each: { ids: true, values: true, seeds: true } },
	reactions: "value",
	budget: { opaque: "a whole budget (`Verify.budget.small` or one of your own), each group overridden by its own key" },
	seed: "value",
	search: { keys: { depth: true, staleness: true, maxSequences: true, downSets: true, probes: true } },
	replicas: { keys: { count: true, branch: true, maxBranches: true, schedules: true, steps: true, transport: true } },
	walks: { keys: { count: true, length: true } },
	orders: { keys: { histories: true, maxEvents: true, exhaustiveUpTo: true, samples: true } },
	storeLaws: { keys: { histories: true, maxEvents: true } },
	queries: { each: { params: true, footprint: true } },
	stores: "value",
	allow: { keys: { truncated: true } },
	lock: { keys: { path: true, env: true } },
	require: { keys: { byConstruction: true, underMerge: true } },
} as const satisfies { readonly [K in keyof Required<Verify.ModelOptions>]: Shape<Verify.ModelOptions[K]> }

/** What replaces a key `Verify.model` took before #372, by its path. */
const verifyRenamed = (path: string): string | undefined => {
	if (path === "commands") return "use `search`; its `budget` is now `maxSequences`"
	if (path === "search.budget") return "use `search.maxSequences`"
	if (path === "replicas.budget") return "use `replicas.maxBranches`"
	if (/^[^.]+\.seed$/.test(path)) return "use the top-level `seed`"
	return undefined
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The keys of a `verify` export that `Verify.model` does not take, each with
 * its replacement if it is one of the old keys: `Verify.model` would ignore
 * them, so the CLI refuses them rather than run a check the author did not mean.
 */
const unknownVerifyKeys = (verify: object): ReadonlyArray<string> => {
	const unknown: Array<string> = []
	const checkKeys = (path: string, value: unknown, keys: Readonly<Record<string, true>>) => {
		if (!isObject(value)) return
		for (const key of Object.keys(value)) if (!Object.hasOwn(keys, key)) unknown.push(`${path}.${key}`)
	}
	for (const [key, value] of Object.entries(verify)) {
		if (!Object.hasOwn(verifyShape, key)) {
			unknown.push(key)
			continue
		}
		const shape: "value" | Opaque | { readonly keys: Readonly<Record<string, true>> } | { readonly each: Readonly<Record<string, true>> } =
			verifyShape[key as keyof typeof verifyShape]
		if (shape === "value" || "opaque" in shape) continue
		if ("keys" in shape) checkKeys(key, value, shape.keys)
		else if (isObject(value)) for (const [name, entry] of Object.entries(value)) checkKeys(`${key}.${name}`, entry, shape.each)
	}
	return unknown.map((path) => {
		const renamed = verifyRenamed(path)
		return renamed === undefined ? path : `${path} (${renamed})`
	})
}

/**
 * `Verify.model` on the module's model, with its `verify` export as the
 * options (Verify's defaults without one): each broken rule's shrunk
 * counterexample as a Mermaid flowchart and exit 1, or that there is none.
 * `@causalog/testing` is the user's: imported only here.
 */
const inspectVerify = ({ model, verify }: ModelModule) =>
	Effect.gen(function* () {
		const unknown = verify === undefined ? [] : unknownVerifyKeys(verify)
		if (unknown.length > 0) {
			return yield* fail(
				`inspect --verify: the module's \`verify\` export has ${unknown.length === 1 ? "a key" : "keys"} Verify.model does not take: ${unknown.join(", ")}.`
			)
		}
		const Testing = yield* Effect.tryPromise({
			try: () => import("@causalog/testing"),
			catch: (cause) =>
				new Failure({
					message: `inspect --verify needs @causalog/testing in your project: ${messageOf(cause)}`,
					exitCode: 1,
				}),
		})
		const outcome = yield* Effect.result(
			Testing.Verify.model(model, (verify ?? {}) as Parameters<typeof Testing.Verify.model>[1])
		)
		if (outcome._tag === "Success") {
			return yield* Console.log(`No counterexample: Verify.model passes on ${model.name}.`)
		}
		const { report } = outcome.failure
		if (report.counterexamples.length === 0) {
			yield* Console.log(report.text)
			return yield* fail(
				`Verify.model fails on ${model.name} with no counterexample: the report printed above shows the failing section.`
			)
		}
		yield* Console.log(
			report.counterexamples
				.map((example) => `%% ${example.rule} (${example.section}): its shrunk counterexample\n${example.mermaid}`)
				.join("\n\n")
		)
		const count = report.counterexamples.length
		const rules = [...new Set(report.counterexamples.map((example) => example.rule))]
		return yield* fail(
			`Verify.model fails on ${model.name}: ${count === 1 ? "a counterexample" : `${count} counterexamples`} to ${rules.join(", ")}.`
		)
	})

// --- The commands ---

/** The command tree of the tool, its handlers reaching out through `options`; `fields`, `run`'s field flags. */
const command = (options: MainOptions = {}, fields: ReadonlyArray<readonly [string, string]> = []) => {
	const describe = Command.make("describe", target, (flags) =>
		Effect.gen(function* () {
			const connection = yield* connect(options, flags)
			const response = yield* connection.request("/openapi.json", { headers: { accept: "application/json" } })
			const document = yield* bodyOf(response)
			if (!response.ok || typeof document !== "object" || document === null) {
				return yield* Effect.fail(answeredError(response.status, document))
			}
			yield* Console.log(describeDocument(document as Json))
		})
	).pipe(Command.withDescription("List the Api's commands and queries, from its OpenAPI document."))

	const run = Command.make(
		"run",
		{
			...target,
			name: Argument.String("command").pipe(Argument.withDescription("The command's name.")),
			input: Flag.String("input").pipe(
				Flag.withDescription("The command's input, as JSON (default {}); or a flag per input field, --<field> <value>."),
				Flag.optional
			),
		},
		(flags) =>
			Effect.gen(function* () {
				if (fields.length > 0 && Option.isSome(flags.input)) {
					return yield* fail(
						`Give the input as --input or as field flags (${fields.map(([field]) => `--${field}`).join(", ")}), not both.`
					)
				}
				const connection = yield* connect(options, flags)
				const input =
					fields.length > 0 ? yield* inputFromFields(connection, flags.name, fields) : yield* parseJson("input", flags.input)
				yield* post(connection, `/commands/${encodeURIComponent(flags.name)}`, input)
			})
	).pipe(
		Command.withDescription(
			"Run a command: prints its ids, position and reply as JSON. Its input is --input '<json>', or a flag per input field (--title Dune), named as the field is written."
		)
	)

	const params = Flag.String("params").pipe(
		Flag.withDescription("The query's parameters, as JSON (default {})."),
		Flag.optional
	)
	const queryName = Argument.String("query").pipe(Argument.withDescription("The query's name."))

	const query = Command.make("query", { ...target, name: queryName, params }, (flags) =>
		Effect.gen(function* () {
			const values = yield* parseJson("params", flags.params)
			const connection = yield* connect(options, flags)
			yield* post(connection, `/queries/${encodeURIComponent(flags.name)}`, values)
		})
	).pipe(Command.withDescription("Run a query: prints its answer and position as JSON."))

	const watchCommand = Command.make("watch", { ...target, name: queryName, params }, (flags) =>
		Effect.gen(function* () {
			const values = yield* parseJson("params", flags.params)
			const connection = yield* connect(options, flags)
			yield* watch(connection, flags.name, values)
		})
	).pipe(Command.withDescription("Watch a query: prints each answer as it changes, one JSON line each."))

	const inspect = Command.make(
		"inspect",
		{
			module: Argument.String("module").pipe(
				Argument.withDescription("The model module, by path: it exports one Model (and optionally `verify`).")
			),
			name: Argument.String("query").pipe(
				Argument.withDescription("The query to inspect: its sources, and with --params the events it folded."),
				Argument.optional
			),
			params,
			footprints: Flag.Boolean("footprints").pipe(
				Flag.withDescription("Print the footprint report of the model's commands."),
				Flag.withDefault(false)
			),
			verify: Flag.Boolean("verify").pipe(
				Flag.withDescription("Run Verify.model: each broken rule's counterexample as a Mermaid DAG (exit 1)."),
				Flag.withDefault(false)
			),
		},
		(flags) =>
			Effect.gen(function* () {
				const views = [Option.isSome(flags.name), flags.footprints, flags.verify].filter(Boolean).length
				if (views !== 1) return yield* fail("inspect: give one of <query>, --footprints or --verify.")
				if (Option.isSome(flags.params) && Option.isNone(flags.name)) {
					return yield* fail("inspect: --params goes with <query>, not with --footprints or --verify.")
				}
				const loaded = yield* loadModule(flags.module)
				if (flags.footprints) return yield* Console.log(yield* Footprint.report(loaded.model))
				if (flags.verify) return yield* inspectVerify(loaded)
				if (Option.isSome(flags.name)) {
					return yield* inspectQuery(loaded.model, flags.name.value, flags.params, options.store)
				}
			})
	).pipe(
		Command.withDescription(
			"Inspect a model module: a query's sources and folded events, the footprints, Verify's counterexamples."
		)
	)

	return Command.make("causalog").pipe(
		Command.withDescription(
			"Talk to a served causalog Api: its commands and queries; inspect a model; deploy it to Postgres without Alchemy."
		),
		Command.withSubcommands([describe, run, query, watchCommand, inspect, ...deployCommands(options, loadModule)])
	)
}

/** The flags `run` takes itself, with a value: every other `--<name>` after `run` is an input field. */
const runValueFlags = new Set(["url", "outputs", "token", "input"])

/** The flags `run` takes itself, without a value (the built-ins). */
const runSwitches = new Set(["help", "version"])

/**
 * `run`'s arguments split into the ones `effect/cli` parses and the field flags (`--title Dune`,
 * `--title=Dune`), in the order given; a message when a field flag has no value (it ends the arguments, or another
 * flag follows it). Other subcommands' arguments are left as they are.
 */
const splitFieldFlags = (
	args: ReadonlyArray<string>
): { readonly args: ReadonlyArray<string>; readonly fields: ReadonlyArray<readonly [string, string]> } | string => {
	if (args[0] !== "run") return { args, fields: [] }
	const kept: Array<string> = ["run"]
	const fields: Array<readonly [string, string]> = []
	for (let i = 1; i < args.length; i++) {
		const arg = args[i]!
		if (arg === "--") {
			kept.push(...args.slice(i))
			break
		}
		const flag = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg)
		if (flag === null) {
			kept.push(arg)
			continue
		}
		const name = flag[1]!
		const inline = flag[2]
		if (runSwitches.has(name)) {
			kept.push(arg)
			continue
		}
		if (runValueFlags.has(name)) {
			// Its value is the next argument unless written inline, whatever it starts with.
			kept.push(arg)
			if (inline === undefined && i + 1 < args.length) kept.push(args[++i]!)
			continue
		}
		// A field flag's value is the next argument, unless that is another flag: `--title=--x` sends `--x`.
		const next = args[i + 1]
		if (inline === undefined && (next === undefined || next.startsWith("--")))
			return `--${name} needs a value (write --${name}=<value> for one that starts with --).`
		fields.push([name, inline ?? args[++i]!])
	}
	return { args: kept, fields }
}

/**
 * Runs the tool on `args` (the arguments after the program's name) and
 * answers its exit code: 0, 2 for a refusal, 1 for any other error. Output
 * goes to `Console` (answers to `log`, errors to `error`).
 *
 * **Example** (Running a command against a served Api)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { layerNode, main } from "@causalog/api/cli"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * // A server in process; against a real one, leave out `fetch` and `env` and set `CAUSALOG_URL`.
 * const server = Api.toWebHandler(Api.make(Library, { expose: { commands, queries } }), Memory.layer(library))
 *
 * // `causalog run BookAdded --title … --isbn …`: prints the command's answer as JSON, then 0.
 * export const exitCode = main(["run", "BookAdded", "--title", "Metis", "--isbn", "978-0300209396"], {
 *   fetch: (input, init) => server.fetch(new Request(input, init)),
 *   env: { CAUSALOG_URL: "http://library.test" },
 * }).pipe(Effect.provide(layerNode))
 * ```
 *
 * **Example** (Deploying a model module to Postgres)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { layerNode, main } from "@causalog/api/cli"
 *
 * // `causalog migrate src/library.ts`: the gate against the kept manifest, the layout, the new manifest; then 0.
 * export const migrated = main(["migrate", "src/library.ts"], {
 *   env: { DATABASE_URL: "postgres://localhost/library", DEPLOYED_MANIFEST: "deploy/manifest.json" },
 * }).pipe(Effect.provide(layerNode))
 *
 * // `causalog manifest src/library.ts`: the manifest `migrate` keeps, printed as JSON, with no database.
 * export const manifest = main(["manifest", "src/library.ts"], { env: {} }).pipe(Effect.provide(layerNode))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const main = (
	args: ReadonlyArray<string>,
	options: MainOptions = {}
): Effect.Effect<0 | 1 | 2, never, Command.Environment> => {
	const split = splitFieldFlags(args)
	if (typeof split === "string") return Effect.as(Console.error(split), 1 as const)
	return Command.runWith(command(options, split.fields), { version: VERSION })(split.args).pipe(
		// No `--wizard` (it reads the terminal's keys) and no `--log-level` (the tool logs nothing).
		Effect.provideService(
			CliConfig.CliConfig,
			CliConfig.make({ builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions] })
		),
		Effect.as(0 as const),
		Effect.catch((error) =>
			error instanceof Failure
				? Effect.as(Console.error(error.message), error.exitCode)
				: // A parse error: effect/cli has printed it with the help.
					Effect.succeed(1 as const)
		),
		Effect.catchDefect((defect) =>
			Effect.as(Console.error(`Unexpected error: ${defect instanceof Error ? defect.message : String(defect)}`), 1 as const)
		)
	)
}

declare const __CAUSALOG_API_VERSION__: string | undefined
const VERSION = typeof __CAUSALOG_API_VERSION__ === "string" ? __CAUSALOG_API_VERSION__ : "0.0.0"

/**
 * What `effect/cli` needs, on Node, from `process` alone: the arguments,
 * standard output, the terminal's width. No files, no child processes.
 *
 * @since 0.1.0
 * @experimental
 */
export const layerNode: Layer.Layer<Command.Environment> = Layer.mergeAll(
	Layer.succeed(Stdio.Stdio)(
		Stdio.make({
			args: Effect.sync(() => process.argv.slice(2)),
			stdout: () => Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => void process.stdout.write(chunk))),
			stderr: () => Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => void process.stderr.write(chunk))),
			stdin: Stream.empty,
			stdoutIsTerminal: Effect.sync(() => process.stdout.isTTY === true),
			stderrIsTerminal: Effect.sync(() => process.stderr.isTTY === true),
		})
	),
	Layer.succeed(Terminal.Terminal)(
		Terminal.make({
			columns: Effect.sync(() => process.stdout.columns ?? 80),
			rows: Effect.sync(() => process.stdout.rows ?? 24),
			size: Effect.die("causalog: no terminal size"),
			readInput: Effect.die("causalog: no terminal input"),
			readLine: Effect.die("causalog: no terminal input"),
			display: (text) => Effect.sync(() => void process.stdout.write(text)),
		})
	),
	FileSystem.layerNoop({}),
	Path.layer,
	Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
		ChildProcessSpawner.make(() => Effect.die("causalog: no child processes"))
	)
)
