# Research notes: Effect 4.2.1 conventions and agent-friendly API design

Gathered 2026-12-15. Plain facts only. Paths are relative to the repo root unless they begin with `E/` (= `node_modules/.pnpm/effect@4.2.1/node_modules/effect/`). Counts are raw line counts over `E/src/**/*.ts` excluding `internal/` (592 files); overload JSDoc is repeated on each overload, so counts overcount unique exports.

## Sources

Local paths use `E/` for `node_modules/.pnpm/effect@4.2.1/node_modules/effect/`. S51 intentionally unused.

| id | title | URL or local path | supports |
|---|---|---|---|
| S1 | effect package.json | `E/package.json` | exports map, `type: module`, version 4.2.1 |
| S2 | effect AGENTS.md (identical to CLAUDE.md) | `E/AGENTS.md` | package-shipped agent guide: gen/fn/services/errors/Schema rules |
| S3 | effect README | `E/README.md` | v4 LTS statement, packages merged into `effect/*`, TS/Node requirements |
| S4 | Context module | `E/src/Context.ts` | `Context.Service`, `Reference`, `Key` types and JSDoc |
| S5 | Schema module | `E/src/Schema.ts` | Schema constructors, `TaggedError`, `Error`, `SchemaError`, decode names |
| S6 | Data module | `E/src/Data.ts` | `Data.Error`, `Data.TaggedError` |
| S7 | Layer module | `E/src/Layer.ts` | `Layer.effect/sync/succeed/unwrap` signatures |
| S8 | Function module | `E/src/Function.ts` | `dual` definition and JSDoc |
| S9 | SqlError | `E/src/sql/SqlError.ts` | SqlError and reason classes |
| S10 | HttpClientError, RpcClientError, AiError, McpClientError | `E/src/http/HttpClientError.ts; E/src/rpc/RpcClientError.ts; E/src/ai/AiError.ts; E/src/ai/McpClientError.ts` | error naming and `reason` pattern |
| S11 | Cause, Config | `E/src/Cause.ts; E/src/Config.ts` | `NoSuchElementError`, `ConfigError` |
| S12 | Effect module | `E/src/Effect.ts` | `fn`, `fnUntraced`, `gen`, `catch*`, `scoped` |
| S13 | Whole `effect` source tree (counts) | `E/src/**/*.ts (592 files, non-internal)` | JSDoc tag counts, constructor naming counts, `*Unsafe` examples |
| S14 | Option, Pipeable | `E/src/Option.ts; E/src/Pipeable.ts` | guards, TypeId, `Pipeable`, JSDoc example |
| S15 | SqlClient, sql barrel | `E/src/sql/SqlClient.ts; E/src/sql/index.ts` | SQL service and module list |
| S16 | @effect/sql-pg 4.2.1 | `node_modules/.pnpm/@effect+sql-pg@4.2.1_effect@4.2.1/node_modules/@effect/sql-pg/{src/PgClient.ts,AGENTS.md}` | `PgClient.make/layer/layerConfig` |
| S17 | http-api modules | `E/src/http-api/*.ts` | HttpApi, Group, Endpoint, Builder, Client, OpenApi |
| S18 | rpc modules | `E/src/rpc/*.ts` | Rpc, RpcGroup, RpcClient, RpcServer, RpcMiddleware |
| S19 | reactivity modules | `E/src/reactivity/*.ts` | Atom, AtomRpc, AtomHttpApi, AsyncResult, registry |
| S20 | effect ai-docs examples | `E/ai-docs/src/**` | official examples: Schema, HttpApi, AI tools, services, errors |
| S21 | ai modules | `E/src/ai/*.ts` | Tool, Toolkit, McpServer |
| S22 | alchemy README | `node_modules/.pnpm/alchemy@2.0.0-beta.88_@effect+platform-node@4.2.1_effect@4.2.1_redis@6.4.0__effect@4.2._bb6b6fb9d2cd34a2a6cd2967e0f54315/node_modules/alchemy/README.md` | first example, agent bootstrap prompt, llms.txt link |
| S23 | alchemy source | `same dir, src/Resource.ts, src/Stack.ts, src/index.ts, src/Alchemist/Entrypoint.ts` | Resource/Stack API, error message style |
| S24 | docker package + this repo | `@alchemy.run/docker src/Volume.ts; examples/company/alchemy.run.ts` | resource+provider declaration; stack usage |
| S30 | Effect v4 API reference | `https://effect.website/docs/v4/api/effect` | 4.2.1 module list; LLM Guide link |
| S31 | effect.website llms files | `https://effect.website/llms.txt (+ llms-full.txt, llms-small.txt)` | all 404 |
| S32 | MIGRATION.md | `https://raw.githubusercontent.com/Effect-TS/effect/main/MIGRATION.md` | v4 migration index, package merge |
| S33 | migration/v3-to-v4.md | `https://raw.githubusercontent.com/Effect-TS/effect/main/migration/v3-to-v4.md` | generated rename map (partly read) |
| S34 | migration/services.md | `https://raw.githubusercontent.com/Effect-TS/effect/main/migration/services.md` | Context.Service replaces Tag/Service |
| S35 | migration/error-handling.md | `https://raw.githubusercontent.com/Effect-TS/effect/main/migration/error-handling.md` | catch renames, catchReason |
| S36 | migration/schema.md | `https://raw.githubusercontent.com/Effect-TS/effect/main/migration/schema.md` | Schema renames |
| S37 | Effect repo LLMS.md | `https://raw.githubusercontent.com/Effect-TS/effect/main/LLMS.md` | agent entry point and rules |
| S38 | effect-smol README | `https://raw.githubusercontent.com/Effect-TS/effect-smol/main/README.md` | repo archived, merged into Effect-TS/effect |
| S39 | Effect v4 Beta blog | `https://effect.website/blog/releases/effect/40-beta` | motivation, unstable modules, package merge |
| S40 | Web search: Effect 4.0 release (InfoQ) | `https://infoq.com/news/2026/11/effect-4-0-release` | LTS, missing stability tags (secondary) |
| S41 | Effect blog: git trick for agents | `https://effect.website/blog/the-one-weird-git-trick-that-makes-coding-agents-more-effect-ive/` | agents and vendored source |
| S42 | v4 docs: importing Effect | `https://effect.website/docs/v4/getting-started/importing-effect` | named vs namespace imports |
| S43 | v4 docs: two error types | `https://effect.website/docs/v4/error-management/two-error-types` | expected errors vs defects |
| S44 | v4 docs: guides index | `https://effect.website/docs/v4/guides` | v4 page paths |
| S45 | v4 docs: services | `https://effect.website/docs/v4/requirements-management/services` | service definition and identifiers |
| S46 | v4 docs: yieldable errors | `https://effect.website/docs/v4/error-management/yieldable-errors` | Data.TaggedError example |
| S47 | v4 docs: dual APIs | `https://effect.website/docs/v4/code-style/dual` | dual explanation |
| S48 | v3 docs: guidelines | `https://effect.website/docs/code-style/guidelines/` | v3 style guidelines |
| S49 | effect-atom README | `https://raw.githubusercontent.com/tim-smart/effect-atom/main/README.md` | standalone atom API |
| S50 | alchemy repo AGENTS.md | `https://github.com/alchemy-run/alchemy (AGENTS.md)` | concepts, provider lifecycle, typed error doctrine |
| S52 | llms.txt proposal | `https://llmstxt.org/` | required file structure |
| S53 | Writing effective tools for agents | `https://www.anthropic.com/engineering/writing-tools-for-agents` | tool design principles |
| S54 | AGENTS.md | `https://agents.md/` | convention description |
| S55 | Bloch on API design (InfoQ) | `https://www.infoq.com/articles/API-Design-Joshua-Bloch` | API design maxims |
| S56 | Package hallucinations study | `https://arxiv.org/abs/2406.10279` | hallucinated package names in generated code |
| S57 | Deprecated API usage study | `https://arxiv.org/abs/2406.09834` | LLMs and library evolution |
| S58 | TypeScript Do's and Don'ts | `https://www.typescriptlang.org/docs/handbook/declaration-files/do-s-and-don-ts.html` | overload and type guidance |
| S59 | Stripe: agents and AI | `https://docs.stripe.com/building-with-llms` | `.md` pages, MCP, skills |
| S60 | Vercel: content negotiation | `https://vercel.com/blog/making-agent-friendly-pages-with-content-negotiation` | markdown for agents |


## What Effect 4.2.1 actually does

### A1. Imports and exports [S1, S2, S3]

- `effect` package.json has `"type": "module"`. The root `exports` map has `.`, `./testing`, and one entry per sub-area, plus a catch-all `./*`.
- There is no `unstable/` path in 4.2.1. Sub-areas that were separate packages in v3 are plain subpaths of `effect`.

```text
// E/package.json  (exports keys, in order)
. ./testing ./ai ./chat ./cli ./cluster ./crypto ./devtools ./encoding ./eventlog ./http
./http-api ./jose ./net ./observability ./persistence ./process ./protobuf ./reactivity
./graphql ./rpc ./schema ./socket ./sql ./workflow ./workers ./ui ./ui/testing ./ui/html ... ./*
```

```json
// E/package.json
"exports": { ".": "./dist/index.js", "./sql": "./dist/sql/index.js", "./rpc": "./dist/rpc/index.js", "./http-api": "./dist/http-api/index.js", "./*": "./dist/*.js" }
```

- README states what moved in:

```text
// E/README.md
In v4, functionality that previously lived in separate packages ships inside `effect` under the
`effect/*` namespaces, including `http`, `http-api`, `rpc`, `cluster`, `workflow`, `cli`, `ai`, `sql`, and `reactivity`.
```

- Root `E/src/index.ts` is a barrel of 149 `export * as X from "./X.ts"` lines (one namespace per module) plus a few function re-exports (`absurd`, `cast`, `flow`, `hole`, `identity`, ...). Each export carries `@stability stable|experimental|unstable`.
- Real sub-area folders under `E/src/`: `ai, chat, cli, cluster, crypto, devtools, encoding, eventlog, graphql, http, http-api, jose, net, observability, persistence, process, protobuf, reactivity, rpc, schema, socket, sql, workers`.
- Module files by area: `sql/{SqlClient,SqlConnection,SqlError,SqlModel,SqlResolver,SqlSchema,SqlStream,Statement,Migrator}.ts`; `http-api/{HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiBuilder,HttpApiClient,HttpApiMiddleware,HttpApiSchema,HttpApiSecurity,HttpApiSwagger,HttpApiScalar,HttpApiTest,OpenApi}.ts`; `rpc/{Rpc,RpcGroup,RpcClient,RpcServer,RpcMiddleware,RpcSerialization,RpcTest,OpenRpc}.ts`; `reactivity/{Atom,AtomRpc,AtomHttpApi,AtomRef,AtomRegistry,AsyncResult,Reactivity,Hydration}.ts`; `ai/{Tool,Toolkit,McpServer,McpClient,LanguageModel,Chat,Prompt,Response,AiError}.ts`.
- Requirements stated in README: TypeScript 5.9+, Node 22.19+, `strict`; "Effect 4.x is a long-term support (LTS) release" [S3].
- Effect 3 differences: `@effect/sql`, `@effect/rpc`, `@effect/platform` (HttpApi), `@effect/ai`, `@effect/cluster`, `@effect/experimental` (reactivity/eventlog) are not separate packages in 4.2.1. Driver packages (`@effect/sql-pg`, `@effect/platform-node`) are still separate [S3, S2].

### A2. Services [S4, S2]

- Service definition API is `Context.Service` (module `Context`). There is no `Context.Tag`, `Context.GenericTag`, `Effect.Service`, or `ServiceMap` in 4.2.1 (`grep "^export const Service\|^export const Tag"` over `Effect.ts`/`Context.ts` finds only `Context.Service`; `E/src/ServiceMap.ts` does not exist).
- Two forms: function style `Context.Service<Shape>("Key")` and class style `Context.Service<Self, Shape>()("Key")`. Key string is the runtime identity.

```ts
// E/src/Context.ts:210 (JSDoc example of Context.Service)
const Database = Context.Service<{ query: (sql: string) => string }>("Database")
class Config extends Context.Service<Config, { port: number }>()("Config") {}
const config = Context.make(Config, { port: 8080 })
```

```ts
// E/src/Context.ts:104-110  (the returned key type)
export interface Service<in out Identifier, in out Shape> extends Key<Identifier, Shape> {
  of(this: void, self: Shape): Shape
  context(self: Shape): Context<Identifier>
  use<A, E, R>(f: (service: Shape) => Effect<A, E, R>): Effect<A, E, R | Identifier>
  useSync<A>(f: (service: Shape) => A): Effect<A, never, Identifier>
}
```

- The shipped agent guide prescribes the class form with a static layer; key naming rule: "should include the package name and the subdirectory path to the service file":

```ts
// E/AGENTS.md  ("Writing Effect services")
export class Database extends Context.Service<Database, {
  query(sql: string): Effect.Effect<Array<unknown>, DatabaseError>
}>()("myapp/db/Database") {
  static readonly layer = Layer.effect(Database, Effect.gen(function*() { ... return Database.of({ query }) }))
}
// If you ever need to access the service type, use `Database["Service"]`
```

- Default-valued services use `Context.Reference` (`E/src/Context.ts:2306`); `ai-docs/src/01_effect/03_services/10_reference.ts` is the example [S2, S20].
- Service access: `yield* Database` (the key is itself an Effect, `Key extends Effect<Shape, never, Identifier>`) [S4].

### A3. Layers [S7, S2]

- `Layer.effect` and `Layer.sync` take the key first; `Layer.effect` has both data-last and data-first forms; `Layer.sync` is used in the package as the curried form `Layer.sync(Key)(() => impl)` (`Layer.ts:1244`: first overload `<I, S>(service: Context.Key<I, S>): (evaluate: LazyArg<S>) => Layer<I>`):

```ts
// E/src/Layer.ts:1404-1412
export const effect: {
  <I, S>(service: Context.Key<I, S>): <E, R>(effect: Effect<S, E, R>) => Layer<I, E, Exclude<R, Scope.Scope>>
  <I, S, E, R>(service: Context.Key<I, S>, effect: Effect<Types.NoInfer<S>, E, R>): Layer<I, E, Exclude<R, Scope.Scope>>
}
// E/src/persistence/KeyValueStore.ts:406
export const layerMemory: Layer.Layer<KeyValueStore> = Layer.sync(KeyValueStore)(() => {
```

- `Layer.scoped` does not exist in 4.2.1 (no `export const scoped` in `E/src/Layer.ts`; `Effect.scoped` does, `Effect.ts:14152`). `Layer.succeed`/`sync`/`effect` are at `Layer.ts:1060,1244,1404`; `Layer.effect` returns `Layer<I, E, Exclude<R, Scope.Scope>>`, i.e. it absorbs `Scope` [S7, S12].
- Raw counts of `export const layer*` names in `E/src`: `layer` 75, `layerWebCrypto` 9, `layerMemory` 6, `layerStorage` 5, `layerFromConfig` 5, `layerHttp` 8, `layerTest` 2, `layerNoop` 4, `layerClient` 2, `layerWith` 2.
- Real examples (path:line, name):
  - `E/src/http/FetchHttpClient.ts:257 layer`
  - `E/src/persistence/KeyValueStore.ts:406 layerMemory`; `:453 layerFileSystem`; `:644 layerSql`
  - `E/src/persistence/Persistence.ts:1188 layerMemory`; `:1199 layerRedis`; `:1231 layerSql`
  - `E/src/persistence/RateLimiter.ts:1002 layerStoreMemory`; `:1481 layerStoreRedis`; `:1497 layerStoreRedisConfig`
  - `E/src/ConfigProvider.ts:946 layer`, `:993 layerAdd`
  - `E/src/Logger.ts:1235 layer`
  - Naming pattern: `layer` (default), `layer<Backend>` (`layerSql`, `layerRedis`, `layerMemory`), `layer<X>Config` for Config-driven (`layerStoreRedisConfig`), `layerTest`, `layerNoop`.

### A4. Constructors [S8, S13]

Raw line counts of top-level `export const` forms in `E/src` (non-internal):

| Form | Count |
|---|---|
| `make` | 194 |
| `make<Suffix>` (e.g. `makeWith`) | 193 |
| `from<X>` | 183 |
| `<name>Unsafe` suffix | 156 (157 incl. function decls) |
| `makeUnsafe` | 17 |
| `unsafe<X>` prefix | 2 (`unsafeTtlToExpires`, `unsafeSecureJsonParse`) |
| `empty` | 31 |
| `of` | 4 |
| `is<X>` guards | 513 |
| `<name>Sync` suffix | 26 |

- Unsafe naming is a suffix: `DateTime.makeUnsafe` (`E/src/DateTime.ts:734`), `DateTime.nowUnsafe` (`:971`), `Ref.makeUnsafe`, `Deferred.makeUnsafe`, `Context.makeUnsafe`, `HashMap.getUnsafe`, `Queue.offerUnsafe`. `unsafeMake` has 0 occurrences.
- 4.2.1 uses the suffix form (`makeUnsafe`, `getUnsafe`); the prefix form `unsafeMake` has 0 occurrences [S13].

### A5. Dual APIs [S8, S13]

```ts
// E/src/Function.ts:105 dual JSDoc example
const sum: {
  (that: number): (self: number) => number
  (self: number, that: number): number
} = Function.dual(2, (self: number, that: number): number => self + that)
sum(2, 3) // => 5
pipe(2, sum(3)) // => 5
```

```ts
// E/src/Option.ts:1499 (Option.map: real definition)
export const map: {
  <A, B>(f: (a: A) => B): (self: Option<A>) => Option<B>
  <A, B>(self: Option<A>, f: (a: A) => B): Option<B>
} = dual(2, <A, B>(self: Option<A>, f: (a: A) => B): Option<B> => isNone(self) ? none() : some(f(self.value)))
```

- JSDoc on `dual`: "Pass either the arity of the uncurried function or a predicate that decides whether the current call is data-first. Arity is the common case. Use a predicate when optional arguments make arity ambiguous." Data-last overload listed first, data-first second.

### A6. Errors [S5, S6, S9, S10, S11]

- Exports in 4.2.1: `Data.Error`, `Data.TaggedError(tag)`, `Schema.Error<Self>(id)(fields)`, `Schema.TaggedError<Self>(id?)(tag, fields)`. `Schema.ErrorClass` / `Schema.TaggedErrorClass` do not exist (0 matches in `E/src/Schema.ts`). `Schema.TaggedError` is `@since 3.10.0`, still present.

```ts
// E/src/Data.ts:919
export const TaggedError: <Tag extends string>(tag: Tag) => new<A extends Record<string, any> = {}>(
  args: Types.VoidIfEmpty<{ readonly [P in keyof A as P extends "_tag" ? never : P]: A[P] }>
) => Cause.YieldableError & { readonly _tag: Tag } & Readonly<A>
```

```ts
// E/src/Schema.ts:17896 (signature head)
export const TaggedError: {
  <Self = never, Brand = {}>(identifier?: string): {
    <Tag extends string, const Fields extends Struct.Fields>(tag: Tag, fields: Fields, annotations?: ...):
      [Self] extends [never] ? MissingSelfGeneric<"Schema.TaggedError"> : Class<Self, TaggedStruct<Tag, Fields>, Cause_.YieldableError & Brand>
```

- Own-error examples, 4.2.1. Of 211 `class X extends (Data.TaggedError|Schema.TaggedError|Schema.Error)` in `E/src`, names mostly end in `Error`; exceptions exist (`BadArgument`, `NotFound`, `Forbidden`, `UniqueViolation`, `ShowHelp`, `MissingOption`, `RateLimited`).

| Class | Base | Fields (excerpt) |
|---|---|---|
| `SqlError` (`sql/SqlError.ts`) | `Schema.TaggedError<SqlError>("effect/sql/SqlError")("SqlError", {...})` | `reason: SqlErrorReason` |
| `ConnectionError`, `UniqueViolation`, `SqlSyntaxError`... (`sql/SqlError.ts`) | `Schema.TaggedError` | `cause: Schema.Defect()`, `message?`, `operation?`, `constraint` (UniqueViolation); getter `isRetryable` |
| `HttpClientError` (`http/HttpClientError.ts:40`) | `Data.TaggedError("HttpClientError")` | `reason: HttpClientErrorReason` (union of `TransportError`, `EncodeError`, `InvalidUrlError`, `StatusCodeError`, `DecodeError`, `EmptyBodyError`) |
| `RpcClientError` (`rpc/RpcClientError.ts:41`) | `Schema.Error<RpcClientError>(TypeId)` | `_tag: Schema.tag("RpcClientError")`, `reason: Union([WorkerErrorReason, SocketErrorReason, HttpClientErrorSchema, RpcClientDefect])` |
| `SchemaError` (`Schema.ts:1219`) | `Data.TaggedError("SchemaError")` | `issue`; `get message()` formats the issue |
| `Cause.NoSuchElementError` (`Cause.ts`) | class, `new Cause.NoSuchElementError("not found")`; guard `Cause.isNoSuchElementError` | message |
| `ConfigError` (`Config.ts:76`) | plain class with `readonly _tag = "ConfigError"` (not `Data.TaggedError`) | |
| `GraphError`, `CronParseError`, `SemVerError`, `PlatformError`, `TextDiffError` | `Data.TaggedError("<Same>")` | |
| `McpClientError`, `AiError` members (`NetworkError`, `RateLimitError`, ...) | `Schema.Error<X>("effect/ai/.../X")` | |

```ts
// E/src/sql/SqlError.ts (shared reason fields)
const ReasonFields = {
  cause: Schema.Defect(),
  message: Schema.optional(Schema.String),
  operation: Schema.optional(Schema.String)
}
```

- Pattern: a top-level error carrying a `reason` field whose value is a tagged union (SqlError, HttpClientError, RpcClientError); recovery via `Effect.catchReason`, `Effect.catchReasons`, `Effect.unwrapReason` (named in `E/AGENTS.md` "Error handling", example `ai-docs/src/01_effect/04_errors/20_reason-errors.ts`) [S2, S20].
- Identifier convention for `Schema.TaggedError`: first argument is a namespaced string `"effect/sql/SqlError/ConnectionError"`, second is the `_tag` `"ConnectionError"`.
- The package's own `E/AGENTS.md` uses `Schema.TaggedError<X>()("X", {...})` and `Schema.Defect()` for the `cause` field [S2].

### A7. Effect.fn and Effect.gen [S12, S2]

```ts
// E/src/Effect.ts:25174
export const fn: fn.Traced & {
  (name: string, options?: SpanOptionsNoTrace & { readonly captureStackTrace?: boolean | undefined }): fn.Traced
  (options: { readonly captureStackTrace?: boolean | undefined }): fn.Traced
  (name: string, options?: SpanOptionsNoTrace): fn.Traced
}
// E/src/Effect.ts:25045
export const fnUntraced: fn.Untraced = internal.fnUntraced
```

```ts
// E/src/Effect.ts JSDoc for fn
const f = Effect.fn("calculateLength")(function*(value: string): Effect.fn.Return<number> {
  return yield* Effect.succeed(value.length)
})
```

- `Effect.gen` takes a generator function with no `Effect.Adapter` argument; `Effect.gen(function*() {...})`; overload `Effect.gen({ self }, function*(this) {...})` (`E/src/Effect.ts:2268`). `Effect.withSpan` at `:18614`.
- Package guidance [S2]: "Pass a string to Effect.fn, which will improve stack traces and also attach a tracing span (using Effect.withSpan behind the scenes). The name string should match the function name." "**Do not** use .pipe with Effect.fn": extra combinators are passed as trailing arguments after the generator. `Effect.fnUntraced` is "preferred for library functions that do not represent a useful tracing boundary". "Avoid functions that only wrap and return `Effect.gen`."
- `Effect.fn` options-first form `Effect.fn("Name")({ self: this }, function*(this: X, ...) {...})` appears in the JSDoc.
- Error handling names: `Effect.catch` (exported via `catch_ as catch`, `Effect.ts:4726`; `catchAll` has 0 occurrences in `Effect.ts`), `Effect.catchCause`, `Effect.catchTag` (`:4783`), `Effect.catchReason` (`:5226`), `Effect.catchReasons` (`:5460`), `Effect.unwrapReason` (`:5838`); also `Effect.catchTags`, `Effect.catchTags`, `Effect.catchReason` used in `E/AGENTS.md` [S2].

### A8. JSDoc conventions [S13]

Counts over non-internal `E/src/**/*.ts`: `@since` 16918, `@category` 15157, `@stability stable` 6797 / `experimental` 2754 / `unstable` 6917, ``import.meta.vitest`` fenced examples 6463, `**Example**` 6618, `**When to use**` 4208, `**Gotchas**` 1457, `@see` 5984, `@deprecated` 4. The literal tag `@example` has 0 uses; examples are a bold heading plus a fenced block.

```ts
// E/src/Option.ts:1469-1498  (Option.map, full JSDoc)
/**
 * Transforms the value inside a `Some` using the provided function, leaving `None` unchanged.
 *
 * **When to use**
 *
 * Use to apply a pure transformation to an `Option`'s present value, especially
 * when chaining transformations in a pipeline.
 *
 * **Details**
 *
 * - `Some` → applies `f` and wraps the result in a new `Some`
 * - `None` → returns `None` unchanged
 *
 * **Example** (Mapping over an Option)
 *
 * ```ts import.meta.vitest
 * import { Option } from "effect"
 * Option.map(Option.some(2), (n) => n * 2) // => Option.some(4)
 * ```
 *
 * @see {@link flatMap} when `f` returns an `Option`
 *
 * @stability stable
 * @category mapping
 * @since 2.0.0
 */
```

- Fixed headings seen: `**When to use**`, `**Details**`, `**Gotchas**`, `**Example** (<title>)`. The "```ts import.meta.vitest" info string marks examples run as tests.

### A9. Guards and type ids [S13, S14]

- Guards `isX` (513 top-level): `Option.isOption`, `Option.isSome` (`Option.ts:385`, `<A>(self: Option<A>) => self is Some<A>`), `Schema.isSchemaError`, `Cause.isNoSuchElementError`.
- TypeId is a string literal key in `"~effect/<Module>"` form, used as a property key (not a `unique symbol`):

```ts
// E/src/Option.ts:37,78-83
const TypeId = "~effect/Option"
export interface None<out A> extends Pipeable, Inspectable {
  readonly _tag: "None"
  readonly [TypeId]: { readonly _A: Covariant<A> }
```

- Other TypeIds: `"~effect/Context/Service"` (`Context.ts:45`), `"~effect/sql/SqlError"` (`sql/SqlError.ts`).
- `Pipeable` (`E/src/Pipeable.ts:46`) is an interface with overloaded `pipe<A, B = never, ...>(this: A, ab, bc, ...)`; `Option.None`/`Some` extend `Pipeable, Inspectable`.
- `Data.TaggedError`/`Schema.TaggedError` instances are `Cause.YieldableError` (can be `yield*`-ed directly in `Effect.gen`).

### A10. Schema [S5, S20]

- Constructors present in `E/src/Schema.ts`: `Struct` (`:3607`, function), `Literal` (`:2743`), `Literals` (`:5091`, takes an array: `Literals<const L extends ReadonlyArray<SchemaAST.LiteralValue>>(literals: L)`), `Union` (`:5031`, takes an array), `TaggedStruct(tag, fields)` (`:6380`), `Class` (`:17582`), `TaggedClass` (`:17718`), `Opaque` (`:6704`), `brand` (`:5370`), `optional` (`:2471`), `optionalKey` (`:2406`), `Record`, `Tuple`, `NullOr`, `Option(value)` (`:16041`), `Int` (`:8031`, `Number.check(isInt())`), `NonEmptyString` (`:9193`, `String.check(isNonEmpty())`), `Defect()`.
- Real example from the package's guide:

```ts
// E/ai-docs/src/01_effect/02_schema/10_schema-basics.ts
export class User extends Schema.Class<User>("path/to/module/User")({
  id: Schema.Int,
  name: Schema.NonEmptyString,
  email: Schema.String,
  role: Schema.Literals(["admin", "member"])
}) {}
export type UserType = typeof User["Type"]
export type UserEncoded = typeof User["Encoded"]
export const decodeUser = Schema.decodeUnknownEffect(User)
export const encodeUser = Schema.encodeEffect(User)
```

- Annotations: instance method `.annotate({...})` (`Schema.ts:210`) and pipeable `Schema.annotate(...)` (`:684`), also `annotateEncoded` (`:717`), `annotateKey` (`:752`). Example: `Schema.String.pipe(Schema.brand("ProductId")).annotate({ description: "..." })` [S20, `71_ai/20_tools.ts`]. The v3 name `annotations` appears only as an optional parameter name, not as a method.
- Validation: refinements via `.check(...)` and `Schema.check(...)` (`:5254`) with `isInt()`, `isNonEmpty()`; defaults via `Schema.withDecodingDefault(Effect.succeed(10))`.
- Parsing functions: `decodeUnknownEffect` (`:1535`), `decodeEffect` (`:1566`), `decodeUnknownResult`, `decodeUnknownOption`, `decodeUnknownPromise`, `decodeUnknownSync`, `decodeSync`, `encodeEffect`. `Schema.decodeUnknown` (v3 name, returned an Effect) does not exist: 0 matches for `export (function|const) decodeUnknown` (only `decodeUnknownEffect/Result/Option/Promise/Sync`). `Schema.decode`/`Schema.encode` exist (`:5833`, `:5922`) but take a `transformation` object (they are transformation combinators, not parse functions).
- Base type names: `Schema.Constraint`, `Schema.Top`; `Schema.Struct.Fields`.
- `Schema.Class`'s first argument is a namespaced identifier string ("path/to/module/User"), same as v3.
- Package-wide guidance: "All validation and domain modeling in Effect is done with `Schema`. AVOID using predicates or manual parsing" and "NEVER write your own helper functions like `isRecord` or `isString`, instead use the helpers from the `Predicate` module" [S2].

### A11. SQL [S15, S16, S9]

- `effect/sql` barrel exports namespaces `Migrator, SqlClient, SqlConnection, SqlError, SqlModel, SqlResolver, SqlSchema, SqlStream, Statement`. `@stability unstable` is tagged on `SqlClient`.

```ts
// E/src/sql/SqlClient.ts:272
export const SqlClient = Context.Service<SqlClient>("effect/sql/SqlClient")
// E/src/sql/SqlClient.ts:51,256
export interface Base extends Constructor { readonly safe: this; readonly withoutTransforms: () => this; readonly reserve: Effect.Effect<Connection.Connection, SqlError, Scope.Scope> ... }
export interface SqlClient extends Base { readonly [TypeId]: typeof TypeId }
```

- Tags: `SqlClient.SqlClient` is a function-style `Context.Service<SqlClient>("effect/sql/SqlClient")` (not a class). Context references for settings: `SqlClient.SafeIntegers`, `SqlClient.BeginTransaction` (`Context.Reference`).
- `@effect/sql-pg@4.2.1` (`node_modules/.pnpm/@effect+sql-pg@4.2.1_effect@4.2.1/node_modules/@effect/sql-pg/src/PgClient.ts`):

```ts
// PgClient.ts:126
export const PgClient = Context.Service<PgClient, PgClient & Client.SqlClient>("@effect/sql-pg/PgClient")
// :281
export const make = <R = never>(options: PgPoolConfig<R>):
  Effect.Effect<PgClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity | R>
// :563
export const layerConfig = <R = never>(config: Config.Wrap<PgPoolConfig<R>>): Layer.Layer<
  PgClient | Client.SqlClient, Config.ConfigError | SqlError, Exclude<R, Scope.Scope | Reactivity.Reactivity>>
// :582
export const layer = <R = never>(config: PgPoolConfig<R>):
  Layer.Layer<PgClient | Client.SqlClient, SqlError, Exclude<R, Scope.Scope | Reactivity.Reactivity>>
```

- Also in PgClient.ts: `makeClient` (`:301`), `layerFrom` (`:546`, takes an acquire effect), `makeCompiler` (`:594`). Config is an interface `PgClientConfig` with `url?: Redacted`, `host`, `port`, `ssl`, `database`, `username`, `password?: Redacted | Effect<Redacted>`.
- The pg and sqlite-node packages ship `AGENTS.md`, `CLAUDE.md`, `README.md`, and `ai-docs/` (same layout as `effect`) [S16].
- `SqlError` shape: `{ _tag: "SqlError", reason: SqlErrorReason }` where each reason is a `Schema.TaggedError` with `cause: Defect`, optional `message`, optional `operation`, getter `isRetryable` (see A6).
- Effect 3 differences: `@effect/sql-pg` `PgClient.layer`/`layerConfig` still exist, but the client is `SqlClient.SqlClient` from `effect/sql`, and `SqlError` is no longer a flat `{cause, message}`; it wraps a tagged `reason` [S9].
- `Model.Class` (`effect/schema` -> `Model.ts`, `VariantSchema.ts`) is the repository-model entry point named in `E/AGENTS.md`: "Define domain models with `Model.Class` to derive schemas for the database and JSON boundaries" [S2].

### A12. HttpApi [S17, S20]

- Everything under `effect/http-api`: `HttpApi`, `HttpApiGroup`, `HttpApiEndpoint`, `HttpApiBuilder`, `HttpApiClient`, `HttpApiMiddleware`, `HttpApiSchema`, `HttpApiSecurity`, `HttpApiError`, `HttpApiSwagger`, `HttpApiScalar`, `HttpApiTest`, `OpenApi`. Servers are `effect/http` (`HttpRouter`, `HttpServer`, `HttpClient`, `FetchHttpClient`), runtime from `@effect/platform-node` (`NodeHttpServer.layer`, `NodeRuntime.runMain`).
- Signatures:

```ts
// E/src/http-api/HttpApi.ts   export const make = <const Id extends string>(identifier: Id): HttpApi<Id, never>
// E/src/http-api/HttpApiGroup.ts   export const make = <const Id extends string, const TopLevel extends boolean = false>(identifier: Id, options?: { readonly topLevel?: TopLevel }): HttpApiGroup<Id, never, TopLevel>
// E/src/http-api/HttpApiEndpoint.ts:1766   export const get = make("GET")   // also post, put, patch, head, options, query ("QUERY")
// E/src/http-api/HttpApiBuilder.ts:149   export const group = <ApiId, Groups, const Identifier, Return>(
//   api: HttpApi<ApiId, Groups>, groupIdentifier: Identifier, build: (handlers: Handlers.FromGroup<...>) => Handlers.ValidateReturn<Return>
// ): Layer.Layer<HttpApiGroup.Service<ApiId, Identifier>, Handlers.Error<Return>, Exclude<Handlers.Context<Return>, Scope.Scope>>
// E/src/http-api/HttpApiBuilder.ts:71   export const layer = (api, options?: { readonly openapiPath?: `/${string}` })
// E/src/http-api/HttpApiClient.ts:661   export const make = (api, options?: { transformClient?, transformResponse?, ... })
```

- Real definition style (builder-as-class plus options-object endpoints; v3's `.addSuccess`/`.setPayload` chain is not used):

```ts
// E/ai-docs/src/51_http-server/fixtures/api/Api.ts and Users.ts
export class Api extends HttpApi.make("user-api").add(UsersApiGroup).add(SystemApi)
  .annotateMerge(OpenApi.annotations({ title: "Acme User API" })) {}
export class UsersApiGroup extends HttpApiGroup.make("users").add(
  HttpApiEndpoint.get("list", "/", { query: { search: Schema.optional(Schema.String) }, success: Schema.Array(User.json) }),
  HttpApiEndpoint.get("getById", "/:id", { params: { id: UserId }, success: User.json, error: UserNotFound.pipe(HttpApiSchema.asNoContent({ decode: () => new UserNotFound() })) }), ...)
```

- Handlers: `HttpApiBuilder.group(Api, "system", Effect.fn(function*(handlers) { return handlers.handleAll({ health: () => Effect.void }) }))`; individual handlers via `handlers.handle(...)` / `handleRaw` (`HttpApiBuilder.ts:396,709`). Server: `HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide([UsersApiHandlers, SystemApiHandlers]))`, then `HttpRouter.serve(AllRoutes).pipe(Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })))`, `Layer.launch(...).pipe(NodeRuntime.runMain)`.
- Client: `export class ApiClient extends Context.Service<ApiClient, HttpApiClient.ForApi<typeof Api>>()("acme/ApiClient") { static readonly layer = Layer.effect(ApiClient, HttpApiClient.make(Api, {...})) }`. OpenAPI: `OpenApi.fromApi`, `OpenApi.annotations`, `HttpApiScalar.layer(Api, { path: "/docs" })`. Testing: `HttpApiTest` (in-memory typed client).
- Guide comment: "Api definitions should **always** be seperate from the server implementation, so that they can be shared between the server and client without leaking server code into clients." [S20]

### A13. Rpc [S18]

```ts
// E/src/rpc/Rpc.ts  make
export const make = <const Tag extends string, Payload extends Schema.Top | Schema.Struct.Fields = Schema.Void, Success extends Schema.Top = Schema.Void, Error extends Schema.Top = Schema.Never, const Stream extends boolean = false>(
  tag: Tag, options?: { readonly payload?: Payload; readonly success?: Success; readonly error?: Error; readonly defect?: DefectSchema; readonly stream?: Stream; readonly primaryKey?: ... })
// E/src/rpc/RpcGroup.ts  make
export const make = <const Rpcs extends ReadonlyArray<Rpc.Any>>(...rpcs: Rpcs): RpcGroup<Rpcs[number]>
// RpcGroup methods (RpcGroup.ts:48-118): add, merge, middleware(m), prefix(p), toHandlers, toLayer, toLayerHandler, of
toLayer<Handlers extends HandlersFrom<R>, EX = never, RX = never>(build: Handlers | Effect.Effect<Handlers, EX, RX>): Layer.Layer<Rpc.ToHandler<R>, EX, ...>
```

- `RpcClient.make(group, { spanPrefix?, spanAttributes?, generateRequestId?, disableTracing?, flatten? })` (`RpcClient.ts:643`); protocol layers `RpcClient.layerProtocolHttp` (`:1282`), `layerProtocolSocket` (`:1575`), `layerProtocolWorker` (`:1796`).
- `RpcServer.layer(group, { disableTracing?, spanPrefix?, concurrency?, disableFatalDefects?, onDisconnect?, onInvalidRequest? })` (`RpcServer.ts:1121`), `RpcServer.layerHttp` (`:1153`), `layerProtocolHttp`, `layerProtocolWebsocket`, `layerProtocolStdio`, `layerProtocolWorkerRunner`; also `RpcServer.make` (`:700`), `toHttpEffect` (`:1571`).
- `RpcMiddleware.Service<Self, { requires?, provides?, clientError? }>()(name, { error, ... })` (`RpcMiddleware.ts:287`) and `RpcMiddleware.layerClient` (`:356`). Serialization: `RpcSerialization`. Errors: `RpcClientError` (see A6). Test: `RpcTest`; docs: `OpenRpc`.

### A14. Atom / reactivity [S19]

- Location: `effect/reactivity` (root `exports` has `./reactivity`), all barrel entries tagged `@stability unstable`. Modules: `Atom, AtomRef, AtomRegistry, AtomRpc, AtomHttpApi, AsyncResult, Reactivity, Hydration`. No `effect-atom` package is installed in `node_modules/.pnpm` (no `atom-react`/`effect-atom` match).
- `Atom.make` (`Atom.ts:452`): overloads include `<A, E>(create: (get: AtomContext) => Effect<A, E, Scope | AtomRegistry>, options?: { initialValue?, uninterruptible? }): Atom<AsyncResult<A, E>>`.
- `Atom.runtime` (`:970`): `export const runtime: RegistryRuntimeFactory = context()`; call signature `<R, E>(create: Layer<R, E, AtomRegistry | Reactivity> | ((get: AtomContext) => Layer<...>)): AtomRuntime<R, E>`; also `runtime.addGlobalLayer`, `runtime.withReactivity(keys)`. `Atom.fn` (`:1350`): `<Arg>() => (fn: (arg, get: FnContext) => Effect<A, E, Scope | AtomRegistry>, options?: { initialValue?, concurrent? }) => AtomResultFn<Arg, A, E>`.
- `AsyncResult<A, E> = Initial<A, E> | Success<A, E> | Failure<A, E>` (`AsyncResult.ts:58`), guards `isInitial`, `isSuccess`, `isFailure`, plus `match`, `builder`. (The Effect 3 / effect-atom name `Result` for this type is `AsyncResult` here; a separate `effect/Result` module (`Result.ts`, `@since 4.0.0`, "Models a value that has already succeeded or failed") exists; there is no `Either.ts` in `E/src`.)
- `AtomRegistry`: `make` (`:147`), `layer` (`:214`), `toStream` (`:232`).
- `AtomRpc.Service<Self>()(id, { group, protocol, spanPrefix?, spanAttributes?, generateRequestId?, disableTracing?, makeEffect?, runtime? })` (`AtomRpc.ts:151`) returns a `Context.Service` class; `AtomHttpApi.Service<Self>()(id, { api, httpClient, transformClient?, transformResponse?, baseUrl?, runtime? })` (`AtomHttpApi.ts:171`). See Section B for the effect-atom README, which documents the earlier standalone package.
- No React hooks (`useAtomValue`) ship in `effect/reactivity`; `effect/ui` exists as a separate experimental framework [S2].

### A15. AI and MCP [S21]

- `effect/ai` modules: `Tool`, `Toolkit`, `McpServer`, `McpClient`, `McpSchema`, `McpProtocol`, `LanguageModel`, `Chat`, `Prompt`, `Response`, `AiError`, `Model`, `Skill`.
- `Tool.make(name, { description?, parameters: Schema.Struct(...), success, failure?, failureMode: "error" | "return" })`; `Toolkit.make(...tools)` (`Toolkit.ts:739`); `toolkit.toLayer(Effect.gen(...))` implements handlers:

```ts
// E/ai-docs/src/71_ai/20_tools.ts
const SearchProducts = Tool.make("SearchProducts", {
  description: "Search the product catalog by keyword",
  parameters: Schema.Struct({ query: Schema.String.annotate({ description: "The search query, e.g. 'wireless headphones'" }), ... }),
  success: Schema.Array(Product),
  failureMode: "error"
})
const ProductToolkit = Toolkit.make(SearchProducts, GetInventory)
```

- Comment in the same file: "The description is shown to the model to help it decide when to call the tool."
- `McpServer` (`McpServer.ts:1061`) is a `Context.Service` class. Functions: `McpServer.layer({ name, version, instructions?, description?, websiteUrl?, icons?, protocols, extensions?, cacheHints?, registrations? })` (`:2668`), `McpServer.run` (`:1814`), `registerToolkit` (`:3449`), `toolkit(toolkit, options?)` (`:3789`, returns `Layer.effectDiscard(registerToolkit(...))`), `resource` (`:4202`), `registerPrompt` (`:4607`).
- Errors in `AiError.ts` and `McpClientError.ts` use `Schema.Error<X>("effect/ai/<Module>/<X>")` (not `TaggedError`) with names ending in `Error`.

### A16. Alchemy 2.0.0-beta.88 (local) [S22, S23, S24]

- Package dir `A/` = `node_modules/.pnpm/alchemy@2.0.0-beta.88_@effect+platform-node@4.2.1_effect@4.2.1_redis@6.4.0__effect@4.2._bb6b6fb9d2cd34a2a6cd2967e0f54315/node_modules/alchemy/`. Ships `bin/ lib/ src/ NOTICE THIRD_PARTY_LICENSES.md README.md`; `bin` is `alchemy` -> `./bin/cli.js`. No `AGENTS.md`, `CLAUDE.md`, `llms.txt`, or docs folder is shipped in the package.
- Agent affordances in the README: tagline "Infrastructure-as-Effects"; a copy-paste "Bootstrap with an AI coding agent" prompt that says "Read https://alchemy.run/llms.txt to load the full documentation index"; links `llms.txt` as "agent-ready documentation index".
- README's first example (verbatim):

```typescript
// A/README.md
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const Uploads = Cloudflare.R2.Bucket("Uploads");

export default Cloudflare.Worker(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Uploads);
    return {
      fetch: Effect.gen(function* () {
        const obj = yield* bucket.get("hello.txt");
        return obj ? HttpServerResponse.text(yield* obj.text()) : HttpServerResponse.text("Not found", { status: 404 });
      }),
    };
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
);
```

README: "One `ReadWriteBucket(Uploads)` call adds the Worker binding at deploy time and hands back a typed client at runtime."

- Import style in Alchemy's own code and README: per-module subpaths of `effect` (`import * as Effect from "effect/Effect"`, `import * as Data from "effect/Data"`, `effect/http/HttpServerResponse`), enabled by the `"./*"` export in `effect`'s map (A1). `effect`'s own `ai-docs` use named imports from the root (`import { Effect, Schema } from "effect"`) [S2, S20].
- Resource declaration (`A/src/Resource.ts:455`): `export function Resource<R extends ResourceLike>(type: R["Type"], options?: ResourceOptions): ResourceClass<R>`. Calling the result gives an Effect: `(id: string, props) => Effect<R, never, Req>`.
- A resource in the Docker package (`@alchemy.run/docker` `src/Volume.ts`): interface `Volume extends Resource<"Docker.Volume", VolumeProps, {attributes}, never, Providers, VolumeLookup> {}`; constructor `export const Volume = Resource<Volume>("Docker.Volume");`; provider `export const VolumeProvider = () => Provider.effect(Volume, ...)` with lifecycle functions `read`, `diff`, `reconcile`, `delete`, each `Effect.fn(function* ({ id, olds, news, output, ... }) {...})`. Props fields carry JSDoc `@default` and "Changing it replaces a managed volume." notes.
- Stack (`A/src/Stack.ts:147`, JSDoc: "What `Alchemy.Stack(...)` returns, and what an `alchemy.run.ts` default-exports: the stack program, not yet run"). Call form: `Stack(stackName, { providers, state, secrets? }, Effect.gen(...))`. Entrypoint default file name `alchemy.run.ts` (`A/src/Alchemist/Entrypoint.ts:18`). `StackProps` has `providers: Layer`, `state: Layer`, `secrets?`.
- This repo's own use (`examples/company/alchemy.run.ts`):

```ts
export default Alchemy.Stack(
	"Company",
	{ providers: Layer.mergeAll(Cloudflare.providers(), Graph.providers()), state: Alchemy.localState() },
	Effect.gen(function* () {
		const gate = yield* Graph.gate(Company)
		yield* Graph.StoreSchema("events", { model: Company, url: Redacted.make(databaseUrl ?? devUrl), ... })
		const api = yield* Api
		return { url: api.url.as<string>() }
	})
)
```

- Public export naming (`A/src/index.ts`): `export * as Plan`, `export * as RemovalPolicy`, `export * as Secrets`, `Stack`, `Provider`, `ProviderCollection`, `inMemoryState`, `localState`; PascalCase for services/resources, camelCase for factories; `export *` of `Resource.ts`, `Input.ts`, `Random.ts`, `Ref.ts`, `Stage.ts`.
- Error text style (verbatim excerpt, `A/src/Resource.ts` ~420-445): the error message names the fix with code:

```text
`${type}<${id}> was yielded without its implementation.`
`\`${id}\` is declared as a bare tag — no props, no inline implementation — so both come from its \`.make(...)\` Layer:`
`  export class ${id} extends ${type}<${id}>()("${id}") {}`
`That Layer is not in scope where \`${id}\` is yielded. Provide it to the Stack's program:`
```

- Another message (`DuplicateLogicalIdError`): "A logical id names one resource in the stack. Yield the existing resource, or give this declaration its own id."
- Alchemy resolves `Resource` calls lazily: a resource may be `yield*`-ed from several places (idempotent registration, comment in `Resource.ts`).

## Web sources

All accessed 2026-12-15. Quotes are as returned by the fetch tool's summariser or from the page; paraphrases are marked "(paraphrase)".

### B1. Effect docs, llms.txt, and v4 conventions

- S31 `https://effect.website/llms.txt`, `.../llms-full.txt`, `.../llms-small.txt`: all three return HTTP 404 on 2026-12-15.
- S30 `https://effect.website/docs/v4/api/effect` (API reference):
  - Describes `effect` version 4.2.1 and "559 modules"; has a v4/v3 switcher.
  - Module categories: Ai, Core, Chat, Cli, Cluster, Crypto, Devtools, Encoding, Eventlog, Graphql, Http Api, Http, Jose, Net, Observability, Persistence, Process, Protobuf, Reactivity, Rpc, Schema, Socket, Sql, Testing, Ui, Workers, Workflow (no `unstable` category).
  - Footer has an "LLM Guide" link to a blog post (S41), not to an llms.txt.
- S39 `https://effect.website/blog/releases/effect/40-beta` (Effect v4 Beta post):
  - "by far, the most ambitious set of changes we have ever made to Effect."
  - New functionality shipped under `effect/unstable/*` without semver guarantees; "v4 ships with 17 unstable modules" (paraphrase). 4.2.1 has no `unstable/` path (A1), and carries `@stability` tags instead.
  - Functionality from `@effect/platform`, `@effect/rpc`, `@effect/cluster` merged into `effect`; platform/provider packages stay separate (`@effect/platform-*`, `@effect/sql-*`, `@effect/ai-*`).
  - All ecosystem packages share one version number.
  - Minimal Effect+Stream+Schema program: about 70 kB (v3) to about 20 kB (v4).
- S40 Web search results on the 4.0 stable release (InfoQ `https://infoq.com/news/2026/11/effect-4-0-release`, not fetched in full; search-result summary only): Effect 4.x LTS; a team follow-up admitted some modules meant to be unstable shipped without a `@stability` tag. Date of the InfoQ article was inconsistent (URL says 2026/11, text says 30 September 2026). Treat as secondary.
- S38 `https://raw.githubusercontent.com/Effect-TS/effect-smol/main/README.md`: "This repository is archived and read-only." V4 history merged into `Effect-TS/effect` `main`; v3 on branch `v3`. Migration guide is `MIGRATION.md` there.
- S32 `https://raw.githubusercontent.com/Effect-TS/effect/main/MIGRATION.md` (index page):
  - Lists "Services: `Context.Tag` -> `Context.Service`" and "Error Handling: `catch*` Renamings".
  - "Many previously separate packages have been merged into the core `effect` package."
  - "if you use `effect@4.0.0`, the matching SQL package is `@effect/sql-pg@4.0.0`."
  - Unstable import paths drop the segment: `effect/unstable/http` becomes `effect/http`.
  - The repo's `migration/` folder lists: `cause.md equality.md error-handling.md fiber-keep-alive.md fiberref.md forking.md generators.md layer-memoization.md runtime.md schema.md scope.md services.md v3-to-v4.md yieldable.md` (via `gh api repos/Effect-TS/effect/contents/migration`).
- S34 `.../migration/services.md`:
  - "In v4, all of these have been replaced by `Context.Service`" (for `Context.Tag`, `Context.GenericTag`, `Effect.Tag`, `Effect.Service`).
  - "The `dependencies` option no longer exists." Layers are wired with `Layer.provide`.
  - `Context.Service` takes a `make` option: `class Logger extends Context.Service<Logger>()("Logger", { make: Effect.gen(...) }) { static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Config.layer)) }`.
  - Layer naming: `layer` is primary; suffixes name variants (`layerTest`, `layerConfig`) (paraphrase).
- S35 `.../migration/error-handling.md`: table rows `Effect.catchAll -> Effect.catch`, `catchAllCause -> catchCause`, `catchAllDefect -> catchDefect`, `catchSome -> catchFilter`, `catchSomeCause -> catchCauseFilter`, `catchSomeDefect -> Removed`; `catchTag`, `catchTags`, `catchIf` unchanged. `Effect.catchReason(errorTag, reasonTag, handler)` / `catchReasons` handle a reason inside a tagged error.
- S36 `.../migration/schema.md` (rows): `decodeUnknown -> decodeUnknownEffect`; `decodeUnknownEither -> decodeUnknownExit`; `Literal("a","b") -> Literals(["a","b"])`; `Literal(null) -> Null`; `annotations(ann) -> annotate(ann)` (v3-only keys `concurrency`, `batching`, `parseOptions` "still compile but are ignored"); `optionalWith(... {exact:true}) -> optionalKey`; `filter(predicate) -> check(makeFilter(predicate))`; `filter(refinement) -> refine(refinement)`; filter names gained an `is` prefix (`greaterThan -> isGreaterThan`). `TaggedError` and `Class` not covered in that file.
- S33 `.../migration/v3-to-v4.md`: generated rename map (1,486,658 characters; only first 100,000 read). Rows seen: `effect/Either -> effect/Result`; `Effectify -> Effect.effectify`. Compare A10: `Schema.decodeUnknown` absent in 4.2.1, matches S36.
- S37 `https://raw.githubusercontent.com/Effect-TS/effect/main/LLMS.md` (same text as the `AGENTS.md` shipped in the 4.2.1 package, S2): entry point for agents; "Avoid unrelated copies of Effect or external documentation, as they may be outdated or incorrect"; uses `Context.Service` with a static `layer`, `Schema.TaggedError`, `Effect.catch`/`catchTag`/`catchTags`; rule "NEVER write your own helper functions like `isRecord` or `isString`".
- S41 `https://effect.website/blog/the-one-weird-git-trick-that-makes-coding-agents-more-effect-ive/`:
  - Vendor the library source with `git subtree --squash` under e.g. `repos/effect` and tell the agent in `AGENTS.md` where it lives (read-only, import from normal dependencies). For v4 it can point to `repos/effect/LLMS.md`.
  - "They're substantially less effective when working from documentation written for humans."
  - "Coding agents rely on patterns and examples, not descriptions."
  - Web fetches give "isolated code snippets without the surrounding structure" (paraphrase); `node_modules` often not enough because compiled code loses structure (paraphrase).
- S42 `https://effect.website/docs/v4/getting-started/importing-effect`: both `import { Effect } from "effect"` and `import * as Effect from "effect/Effect"` work; named imports can cause tree-shaking issues "when a bundler doesn't support deep scope analysis" (Rolldown, Rollup, Webpack 5+ listed as supporting it).
- S43 `https://effect.website/docs/v4/error-management/two-error-types`: expected errors are tracked in the error channel and recovered with `Effect.catch`/`Effect.catchTag`; defects are not tracked in the error channel, and the page "advises against recovering from defects inside domain logic" (paraphrase).
- S44 `https://effect.website/docs/v4/guides` index (v4 paths): `/docs/v4/requirements-management/{services,default-services,layers,layer-memoization}`; `/docs/v4/error-management/{expected-errors,unexpected-errors,...,yieldable-errors}`; `/docs/v4/code-style/{guidelines,dual,branded-types,pattern-matching,do,control-flow}`; `/docs/v4/schema/*`. Every file under `/docs/v4/` was treated as v4 by the fetch.
- S45 `https://effect.website/docs/v4/requirements-management/services`:

```ts
class Random extends Context.Service<Random, { readonly next: Effect.Effect<number> }>()("MyRandomService") {}
```

  "You need to specify an identifier to make the service key global." Identifier strings in the page are `"MyRandomService"`, `"MyLoggerService"`, and plain `"Config"` (no fixed rule). This differs from `E/AGENTS.md`, which prescribes `"myapp/db/Database"` (package plus path) [S2].
- S46 `https://effect.website/docs/v4/error-management/yieldable-errors`: shows `Data.Error` and `Data.TaggedError`; `return yield* new NotFound({ id })`; warns tags must be unique ("TypeScript won't enforce this", paraphrase); does not mention `Schema.TaggedError`. `E/AGENTS.md` uses `Schema.TaggedError` throughout [S2]: two sources inside Effect's own material use different base classes.
- S47 `https://effect.website/docs/v4/code-style/dual`: "When an API supports both variants, we call them 'dual' APIs." Data-last = `pipe(effect, Effect.map(func))`; data-first = `Effect.map(effect, func)`. Page does not mention `Function.dual`.
- S48 `https://effect.website/docs/code-style/guidelines/` (v3 page, says "You're viewing v3"): two guidelines only: use `runMain`; "Avoid tacit usage" (write `Effect.map((x) => fn(x))` not `Effect.map(fn)`), because overloaded functions can lose generics and traces can be less clear. v3 page, not verified for v4.

### B2. effect-atom

- S49 `https://raw.githubusercontent.com/tim-smart/effect-atom/main/README.md` (package `@effect-atom/atom`, React in `@effect-atom/atom-react`; no status/version stated):

```ts
const countAtom = Atom.make(0).pipe(Atom.keepAlive)
const runtimeAtom = Atom.runtime(Users.Default)
const usersAtom = runtimeAtom.atom(Effect.gen(function* () { /* yield* Users ... */ }))
const logAtom = Atom.fn(Effect.fnUntraced(function* (arg: number) { yield* Effect.log("got arg", arg) }))
const count = useAtomValue(countAtom); const setCount = useAtomSet(countAtom)
class CountClient extends AtomRpc.Tag<CountClient>()("CountClient", { group: Rpcs, protocol: RpcClient.layerProtocolSocket({ retryTransientErrors: true }) }) {}
class CountClient extends AtomHttpApi.Tag<CountClient>()("CountClient", { api: Api, httpClient: FetchHttpClient.layer, baseUrl: "http://localhost:3000" }) {}
```

  - Uses `Users.Default` (v3 `Effect.Service` default layer), `AtomRpc.Tag`, `AtomHttpApi.Tag`, `runtimeAtom.atom(...)`, `Result` for effectful atom values.
  - Contrast with 4.2.1 in-package names (A14): `AtomRpc.Service`, `AtomHttpApi.Service`, `AsyncResult`, `Atom.runtime(layer)` and `Atom.make(effect)`; no React hooks in `effect/reactivity`.

### B3. Alchemy

- S50 `https://github.com/alchemy-run/alchemy` (via `gh api`): root has `AGENTS.md` (131,015 bytes, mirrored as `CLAUDE.md`), `.agents/`, `.claude/`, `.claude-plugin/`, `skills.sh.json`, `website/`, `examples/`. Root `AGENTS.md` excerpts:
  - "Alchemy Effect is an Infrastructure-as-Effects (IaE) framework that extends Infrastructure-as-Code (IaC) by combining business logic and infrastructure config into a single, type-safe program expressed as Effects."
  - Defines glossary terms: Resource ("a named entity that is configuted with 'Input Properties' and produces 'Output Attributes'"), Stack, Stage, Logical ID, Physical Name, Binding, Binding.Service, Capability.
  - Provider lifecycle operations: Diff, Read, Pre-Create, Observe, Reconcile, Lookup, Delete (Delete "must be designed as idempotent").
  - File convention: "Resource contract and provider are co-located in the same file."
  - Binding convention: split by access into `Read` / `Write` / `ReadWrite` services; two implementations per capability, `*Binding` and `*Http`.
  - "Typed Error Doctrine": every error an operation can produce "MUST be a tagged error in that operation's type-level error union"; forbidden patterns include `(e as { _tag?: string })._tag === "Forbidden"` and catching a catch-all HTTP error by status; required pattern is `Effect.catchTag("WidgetNotFound", ...)`; "use a meaningful, resource-specific tag (e.g. `WidgetNotFound`, not a bare `NotFound`)" (paraphrase).
  - Docs are "auto-generated from source-code JSDoc - DO NOT manually edit".
- Local README of the package (A16) points agents to `https://alchemy.run/llms.txt`.
- Alchemy docs pages (`alchemy.run/llms.txt`, `v2.alchemy.run/llms.txt`, `alchemy.run/concepts/resource/`, `alchemy.run/what-is-alchemy/`) failed to load through the fetch tool ("Command failed with no output"); `curl` from the shell also returned no response. Only search-result summaries are available (see Not verified).
- Web search summary (not primary): v2 docs describe a provider as implementing "reconcile, delete, diff, and read" and providers as Effect Layers; some mirror sites still show an older async `Resource("provider::Name", ...)` API (paraphrase of search result; source URLs `https://v2.alchemy.run/concepts/provider/`, `https://v2.alchemy.run/llms.txt`).
- "alchemy-effect": the repo's own `AGENTS.md` opens "Alchemy Effect is an Infrastructure-as-Effects (IaE) framework" (S50); a separate page or package named "alchemy-effect" was not found.

### B4. Agent-friendly API, SDK, and docs design

- S52 `https://llmstxt.org/` (the proposal):
  - Required structure, in order: optional BOM; "An H1 with the name of the project or site. This is the only required section."; blockquote summary; optional `Base URL:` line; optional detail blocks (H1/H2 reserved); zero or more H2 sections that each hold a list of links (markdown hyperlink plus optional `:` notes).
  - Pages that agents may need should offer clean Markdown "at the same URL as the original page" by appending `.md` (or `index.md` for directory URLs).
  - Discovery via `rel="alternate" type="text/markdown"` and `rel="describedby"` links or HTTP `Link:` headers.
  - Page does not mention an `llms-full` file.
- S53 `https://www.anthropic.com/engineering/writing-tools-for-agents` (Anthropic engineering, "Writing effective tools for agents"):
  - "input parameters should be unambiguously named"
  - "Namespacing (grouping related tools under common prefixes) can help delineate boundaries between lots of tools"
  - "return only high signal information back to agents"
  - "implementing some combination of pagination, range selection, filtering, and/or truncation"
  - "clearly communicate specific and actionable improvements, rather than opaque error codes"
  - "think of how you would describe your tool to a new hire on your team"
  - "Avoid ambiguity by clearly describing (and enforcing with strict data models) expected inputs and outputs."
  - "Too many tools or overlapping tools can also distract agents from pursuing efficient strategies."
- S54 `https://agents.md/`:
  - "A simple, open format for guiding coding agents"; a Markdown file at the repo root; no required fields; usual sections: project overview, build and test commands, code style, testing, security.
  - For monorepos, nested `AGENTS.md` files are allowed and "the closest file to the edited code takes precedence" (paraphrase).
  - Distinct from README: holds agent-specific context that would "clutter a README" (paraphrase). Stewarded by the Agentic AI Foundation under the Linux Foundation; used by "over 60k" open-source projects (page's claim); supported by Codex, Cursor, Copilot coding agent, Gemini CLI, Aider, Zed, opencode and others.
- S55 `https://www.infoq.com/articles/API-Design-Joshua-Bloch` (Bloch, "How to Design a Good API and Why it Matters"; fetched via InfoQ article, not the slide PDF; the PDF fetch at `cin.ufpe.br` returned unreadable binary and its paraphrase was discarded):
  - "APIs should be easy to use and hard to misuse."
  - "APIs should be self-documenting"
  - "Public APIs, like diamonds, are forever."
  - "When in doubt, leave it out."
  - "Use consistent parameter ordering across methods."
  - "Overload with care." (methods with different behaviour should have different names)
  - "Fail fast." / "Obey the principle of least astonishment."
  - "Document every exported API element: every class, method, field, and parameter."
- S56 `https://arxiv.org/abs/2406.10279` (via search result, "We Have a Package for You!"): 16 code-generation models, 576,000 code samples, 205,474 hallucinated package names released; retrieval augmentation, self-detected feedback and fine-tuning reduced hallucination (one model below 3%). About non-existent packages, not API member names.
- S57 `https://arxiv.org/abs/2406.09834` (Wang et al., "LLMs Meet Library Evolution: Evaluating Deprecated API Usage in LLM-based Code Completion", ICSE'25; submitted 14 Jun 2024, revised 13 Feb 2025): seven LLMs, 145 API mappings from eight Python libraries, 28,125 completion prompts; measures "API usage plausibility and deprecated usage rate"; abstract gives no percentages. Proposed fixes: ReplaceAPI, InsertPrompt.
- S58 `https://www.typescriptlang.org/docs/handbook/declaration-files/do-s-and-don-ts.html`:
  - "TypeScript chooses the first matching overload when resolving function calls." (specific signatures before general ones)
  - Do not write overloads that differ only in callback arity; use optional parameters only when all overloads share a return type; prefer a union type over overloads when only one argument position differs, "unless the return types differ."
  - "It's always legal for a callback to disregard a parameter, so there's no need for the shorter overload."
  - Do not use `Number`, `String`, `Boolean`, `Symbol`, `Object`; prefer `unknown` over `any`.
- S59 `https://docs.stripe.com/building-with-llms` (titled "Agents and AI on Stripe"): "Plain-text docs: Append `.md` to any docs.stripe.com URL"; an MCP server at `https://mcp.stripe.com`; "Agent skills" catalog at `/.well-known/skills/index.json`; `stripe docs` prints pages in a terminal.
- S60 `https://vercel.com/blog/making-agent-friendly-pages-with-content-negotiation` (3 Feb 2026): "This works better than hosting separate .md URLs because content negotiation requires no site-specific knowledge."; "A markdown sitemap gives agents a structured table of contents with human-readable titles and parent-child relationships." Search summary: Vercel KB says llms.txt and markdown mirrors help discovery but "do not replace accurate, fetchable source pages" (paraphrase, not fetched directly); third-party audits (Fern, Mintlify) disagreed on how well Vercel follows llms.txt structure.

## Not verified

- The `effect-docs` MCP tools `effect_docs_search` / `get_effect_doc` were not available in this session; all Effect facts come from installed 4.2.1 files and fetched pages.
- `https://effect.website/llms.txt`, `llms-full.txt`, `llms-small.txt`: 404, so their (non-)contents are not known beyond that.
- Alchemy docs site pages (alchemy.run, v2.alchemy.run): not readable in this session; "concepts" claims rely on the package, its README, the GitHub `AGENTS.md`, and search summaries.
- `alchemy-effect` as a package or doc page: not found.
- The effect.website v4 pages for managing layers, expected errors, branded types, pattern matching, guidelines: only the services, yieldable-errors, dual, importing, two-error-types pages were read. The v3 guidelines page was read and is labelled v3.
- `migration/v3-to-v4.md`: only the first 100,000 of about 1.49M characters were read; no row for `Context.Tag`, `Effect.Service`, `TaggedError`, `unsafeMake`, `Layer.scoped` was found in that portion. The `Layer.scoped` and `unsafe*` differences are verified from 4.2.1 source only, not from a migration document.
- `SCHEMA.md` (linked from `E/AGENTS.md`): not fetched.
- Whether `Schema.TaggedError` or `Data.TaggedError` is the recommended base in 4.2.1: the package's `AGENTS.md` and the `effect/ai-docs` use `Schema.TaggedError`; the v4 web docs "Yieldable errors" page uses `Data.TaggedError`. Both exist in 4.2.1.
- InfoQ's 4.0 release article was seen only as a search-result summary; the exact release date is inconsistent in that source.
- Bloch slides were not read directly (InfoQ article used instead). No source was found for LLM hallucination of API member names within one library (S56 covers package names, S57 covers deprecated API use).
- JSDoc counts are raw line counts including repeated per-overload comments; unique exports were not counted.
- `@effect/sql-sqlite-node`, `@effect/platform-node`, `@effect/vitest` 4.2.1 were located under `node_modules/.pnpm/` but their exports were not inspected beyond noting that sql-pg and sql-sqlite-node ship `AGENTS.md`/`ai-docs` (only sql-pg checked directly).
