/**
 * The `causalog` command-line tool (U03, second half): a served `Api`, over
 * its plain HTTP surface (`Http`), from a terminal or a script.
 *
 *     causalog describe                                   the commands and queries, from /openapi.json
 *     causalog run <Command> --input '<json>'             POST /commands/<Command>
 *     causalog query <Query> --params '<json>'            POST /queries/<Query>
 *     causalog watch <Query> --params '<json>'            GET /queries/<Query>/watch: one JSON answer per line
 *
 * Where the `Api` is served: `--url <url>`, else the `url` output of a stack's
 * outputs file (`--outputs <file>`, read as JSON: no Alchemy here, DR-09), else
 * `GES_URL`. `--token` (or `GES_TOKEN`) is sent as `Authorization: Bearer <token>`.
 *
 * Exit codes: 0 success; 2 a refusal (a `RequirementFailed`: its tag and
 * message on standard error); 1 any other error.
 *
 * Its own entry (`@causalog/api/cli`) so that a server importing
 * `@causalog/api` does not load `effect/cli`.
 *
 * @module
 */
import { Console, Data, Effect, FileSystem, Layer, Option, Path, Sink, Stdio, Stream, Terminal } from "effect"
import { Argument, CliConfig, Command, Flag, GlobalFlag } from "effect/cli"
import { ChildProcessSpawner } from "effect/process"

/** What the tool reaches outside itself: the network, the environment, files. */
export interface MainOptions {
	/** The `fetch` to call: the global one unless given (a test's `Http.toWebHandler(…).fetch`). */
	readonly fetch?: typeof globalThis.fetch
	/** The environment variables (`GES_URL`, `GES_TOKEN`): `process.env` unless given. */
	readonly env?: Readonly<Record<string, string | undefined>>
	/** Reads a file as text (`--outputs`): `node:fs` unless given. */
	readonly readFile?: (path: string) => Promise<string>
}

/** A failure of the tool: its message on standard error, and the exit code. */
class Failure extends Data.TaggedError("CliFailure")<{ readonly message: string; readonly exitCode: 1 | 2 }> {}

const fail = (message: string) => Effect.fail(new Failure({ message, exitCode: 1 }))

/** An error the `Api` answered with (tagged JSON, ER01), as a failure; a `RequirementFailed` is a refusal. */
const answeredError = (status: number, body: unknown): Failure => {
	const error = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
	const tag = typeof error["_tag"] === "string" ? error["_tag"] : undefined
	const message = typeof error["message"] === "string" ? error["message"] : undefined
	if (tag === "RequirementFailed") {
		const refusal = typeof error["errorTypeName"] === "string" ? error["errorTypeName"] : tag
		const requirement = typeof error["requirementName"] === "string" ? ` (${error["requirementName"]})` : ""
		return new Failure({
			message: `refused: ${refusal}${requirement}${message === undefined ? "" : `: ${message}`}`,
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
		Flag.withDescription("The URL the Api is served at (else --outputs, else GES_URL)."),
		Flag.optional
	),
	outputs: Flag.String("outputs").pipe(
		Flag.withDescription("A stack's outputs (JSON): its `url` is where the Api is served."),
		Flag.optional
	),
	token: Flag.String("token").pipe(
		Flag.withDescription("Sent as `Authorization: Bearer <token>` (else GES_TOKEN)."),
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
		const url = Option.isSome(flags.url) ? flags.url.value : ((yield* fromOutputs) ?? env["GES_URL"])
		if (url === undefined || url === "") return yield* fail("No URL: pass --url, --outputs <file>, or set GES_URL.")
		const baseUrl = url.replace(/\/+$/, "")
		const token = Option.getOrUndefined(flags.token) ?? env["GES_TOKEN"]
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
	const schema = resolveRef(document, operation["requestBody"]?.content?.["application/json"]?.schema)
	const properties = schema?.["properties"]
	if (typeof properties !== "object" || properties === null) return ""
	const required = new Set<string>(Array.isArray(schema?.["required"]) ? schema["required"] : [])
	return Object.keys(properties)
		.map((name) => (required.has(name) ? name : `${name}?`))
		.join(", ")
}

/** The commands and queries of an OpenAPI document of an `Api` (`Http.openApi`): name, input fields, description. */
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
		"Commands (causalog run <Command> --input '<json>')",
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

// --- The commands ---

/** The command tree of the tool, its handlers reaching out through `options`. */
const command = (options: MainOptions = {}) => {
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
				Flag.withDescription("The command's input, as JSON (default {})."),
				Flag.optional
			),
		},
		(flags) =>
			Effect.gen(function* () {
				const input = yield* parseJson("input", flags.input)
				const connection = yield* connect(options, flags)
				yield* post(connection, `/commands/${encodeURIComponent(flags.name)}`, input)
			})
	).pipe(Command.withDescription("Run a command: prints its ids, position and reply as JSON."))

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
	).pipe(Command.withDescription("Run a query: prints its answer and frontier as JSON."))

	const watchCommand = Command.make("watch", { ...target, name: queryName, params }, (flags) =>
		Effect.gen(function* () {
			const values = yield* parseJson("params", flags.params)
			const connection = yield* connect(options, flags)
			yield* watch(connection, flags.name, values)
		})
	).pipe(Command.withDescription("Watch a query: prints each answer as it changes, one JSON line each."))

	return Command.make("causalog").pipe(
		Command.withDescription("Talk to a served causalog Api: its commands and queries."),
		Command.withSubcommands([describe, run, query, watchCommand])
	)
}

/**
 * Runs the tool on `args` (the arguments after the program's name) and
 * answers its exit code: 0, 2 for a refusal, 1 for any other error. Output
 * goes to `Console` (answers to `log`, errors to `error`).
 */
export const main = (
	args: ReadonlyArray<string>,
	options: MainOptions = {}
): Effect.Effect<0 | 1 | 2, never, Command.Environment> =>
	Command.runWith(command(options), { version: VERSION })(args).pipe(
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

declare const __CAUSALOG_API_VERSION__: string | undefined
const VERSION = typeof __CAUSALOG_API_VERSION__ === "string" ? __CAUSALOG_API_VERSION__ : "0.0.0"

/**
 * What `effect/cli` needs, on Node, from `process` alone: the arguments,
 * standard output, the terminal's width. No files, no child processes.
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
