/**
 * The one file of causalog that imports Alchemy (DR-09, `docs/decisions/2026-12-deployment-boundary.md`
 * §1 and §4). Every other module of this package takes Alchemy's symbols from here, so a change in Alchemy's
 * surface is this file's diff. `pnpm alchemy-imports` fails on an Alchemy import anywhere else in the repository.
 *
 * The pinned list (`docs/architecture/alchemy-integration.md` §4.2), with where each lives at 2.0.0-beta.88:
 *
 * | Symbol           | Module                          |
 * |------------------|---------------------------------|
 * | `Action`         | `alchemy`                       |
 * | `Binding`        | `alchemy/Binding` (namespace)   |
 * | `Hyperdrive`     | `@alchemy.run/cloudflare/Hyperdrive` (namespace: `Connect`, `ConnectBinding`, `Connection`) |
 * | `declareHostClass` | `@alchemy.run/cloudflare/Workers/ObjectHost` (a Durable Object class, SQLite storage, declared on the Worker) |
 * | `placeObjects`   | `@alchemy.run/cloudflare/Workers/ObjectHost` (a namespace's jurisdiction and location hint) |
 * | `DurableObjectState` | `@alchemy.run/cloudflare/Workers/DurableObjectState` (the object's state: `raw.storage`, its sockets) |
 * | `Lambda`         | `@alchemy.run/aws/Lambda` (namespace: `HandlerContext`) |
 * | `Callbacks`      | `alchemy`                       |
 * | `CloudWatch`     | `@alchemy.run/aws/CloudWatch` (namespace: `Alarm`) |
 * | `ObjectHost`     | `alchemy/Workers/ObjectHost`    |
 * | `Output`         | `alchemy/Output` (namespace)    |
 * | `RDS`            | `@alchemy.run/aws/RDS` (namespace: `Connect`, `ConnectionInfo`, `ConnectOptions`, `ConnectResource`) |
 * | `SQS`            | `@alchemy.run/aws/SQS` (namespace: `Queue`, `QueueSink`, `QueueEventSource`, `consumeQueueMessages`) |
 * | `Provider`       | `alchemy/Provider` (namespace: `Provider`, `succeed`, `effect`) |
 * | `ProviderLayer`  | `alchemy/Local/ProviderLayer` (namespace: `dual`) |
 * | `Resource`       | `alchemy`                       |
 * | `RuntimeContext` | `alchemy`                       |
 * | `Stack`          | `alchemy`                       |
 *
 * Running a stack in-process, as `alchemy dev` does, without the CLI (the package's own tests; `CausalogTest.stack`):
 *
 * | Symbol           | Module                          |
 * |------------------|---------------------------------|
 * | `AlchemyContext` | `alchemy/AlchemyContext`        |
 * | `Apply`          | `alchemy/Apply` (namespace: `apply`) |
 * | `InMemoryState`  | `alchemy/State/InMemoryState` (namespace: `inMemoryState`) |
 * | `Plan`           | `alchemy/Plan` (namespace: `make`) |
 * | `Stage`          | `alchemy/Stage`                 |
 *
 * Types only: `Input` (`alchemy/Input`), a prop that may be another resource's output.
 *
 * The weekly canary (`.github/workflows/alchemy-canary.yml`) type-checks this file against `alchemy@latest` and runs
 * `src/test/alchemy.test.ts`, which checks every name in `PINNED` is a value here.
 */
export { Action, Callbacks, Resource, RuntimeContext, Stack } from "alchemy"
export * as Binding from "alchemy/Binding"
export * as CloudWatch from "@alchemy.run/aws/CloudWatch"
export * as Hyperdrive from "@alchemy.run/cloudflare/Hyperdrive"
export * as Lambda from "@alchemy.run/aws/Lambda"
export * as Output from "alchemy/Output"
export * as Provider from "alchemy/Provider"
export * as RDS from "@alchemy.run/aws/RDS"
export * as SQS from "@alchemy.run/aws/SQS"
export * as ProviderLayer from "alchemy/Local/ProviderLayer"
export { ObjectHost } from "alchemy/Workers/ObjectHost"
export { declareHostClass, placeObjects } from "@alchemy.run/cloudflare/Workers/ObjectHost"
export { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
export { AlchemyContext } from "alchemy/AlchemyContext"
export * as Apply from "alchemy/Apply"
export * as InMemoryState from "alchemy/State/InMemoryState"
export * as Plan from "alchemy/Plan"
export { Stage } from "alchemy/Stage"
export type { Input } from "alchemy/Input"

/** The Alchemy symbols this package may use; adding one is an edit here, to this list and to the test. */
export const PINNED = [
	"Action",
	"AlchemyContext",
	"Apply",
	"Binding",
	"Callbacks",
	"CloudWatch",
	"declareHostClass",
	"DurableObjectState",
	"Hyperdrive",
	"InMemoryState",
	"Lambda",
	"ObjectHost",
	"Output",
	"placeObjects",
	"Plan",
	"Provider",
	"ProviderLayer",
	"RDS",
	"Resource",
	"RuntimeContext",
	"SQS",
	"Stack",
	"Stage",
] as const
