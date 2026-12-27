// #208 (L05b): the wake as one SQS queue per class, and an SQS batch read back as wake signals. The SQS.QueueSink
// binding is the only stand-in (L05b-2): it records what each queue was sent. The queues are the ones
// `CausalogAws.wakeQueues(model)` declares, so the stand-in tells them apart by the queue it is bound to. C3 appends
// through a Postgres store and needs `GES_PG_URL` (skipped without it, as every Postgres suite); C4 needs no database.
//
// `@causalog/alchemy/Aws` is loaded as `import(/* @vite-ignore */ specifier)` (batch 2's N5): vite resolves a literal
// import when it transforms the file, so an entry that does not exist yet would fail the whole file.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S, Sink } from "effect"
import { Model, Registry } from "causalog"
import { Postgres } from "@causalog/postgres"

import * as Internal from "../internal/alchemy.js"
import { RuntimeContext, Stack } from "../internal/alchemy.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { sequencePosition, sequenceOf } from "../../../causalog/src/Position.js"
import { Wake } from "../../../causalog/src/Wake.js"
import { describePg, pgLayer } from "../../../postgres/src/test/postgresFixtures.js"

/** The entry under test, named by a variable so vite leaves the import to run time. */
const awsEntry = "../Aws.js"

/**
 * Checkpoints on what the entry returns. Until `../Aws.js` exists the entry is `any` (its import is marked), and the
 * explicit type keeps the test's own types; once it exists, the entry's value must be assignable to it.
 */
const typed =
	<A, E = unknown, R = never>() =>
	(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		effect
const typedLayer =
	<ROut, E = unknown, RIn = never>() =>
	(layer: Layer.Layer<ROut, E, RIn>): Layer.Layer<ROut, E, RIn> =>
		layer

/** The wake's two queues, as `wakeQueues` declares them: resources named by their fully qualified names. */
interface WakeQueues {
	readonly INTERACTIVE: { readonly FQN: string }
	readonly NEAR: { readonly FQN: string }
}

/** What `fromSqs` reads from an SQS event: the signals with their message ids, and the records it could not read. */
interface FromSqs {
	readonly signals: ReadonlyArray<{ readonly messageId: string; readonly signal: Wake.Signal }>
	readonly failed: ReadonlyArray<{ readonly messageId: string }>
}

/** Two tags: a loan (INTERACTIVE when its tag is listed) and a book (NEAR). */
const lending = Registry.define({
	Lending: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		LoanOpened: { payload: { member: S.String }, oneFactPer: ["member"] },
	},
})
const model = Model.make("Lending", { events: lending, commands: [], queries: [], rules: [] })

/** A stack to declare the queues in, as the function's construction phase has one. */
const stackLayer = () => Layer.succeed(Stack, { name: "Test", stage: "test", resources: {}, bindings: {}, actions: {} })

/**
 * A stand-in for `SQS.QueueSink`'s service: the sink bound to a queue records each message body under that queue's
 * fully qualified name.
 */
const recordingSinks = () => {
	const sent: Record<string, Array<string>> = {}
	const service = (queue: { readonly FQN: string }) =>
		Effect.succeed(
			Sink.forEach((entry: { readonly MessageBody?: string | undefined }) =>
				Effect.sync(() => {
					;(sent[queue.FQN] ??= []).push(entry.MessageBody ?? "")
				})
			)
		)
	return { sent, service }
}

const decodeSignal = S.decodeUnknownSync(S.fromJsonString(Wake.Signal))

/** An SQS record of the Lambda event, with `body`. */
const sqsRecord = (messageId: string, body: string) => ({
	messageId,
	receiptHandle: `receipt-${messageId}`,
	body,
	attributes: {
		ApproximateReceiveCount: "1",
		SentTimestamp: "1766491200000",
		SenderId: "AIDATEST",
		ApproximateFirstReceiveTimestamp: "1766491200001",
	},
	messageAttributes: {},
	md5OfBody: "0",
	eventSource: "aws:sqs",
	eventSourceARN: "arn:aws:sqs:eu-west-1:000000000000:wake-near",
	awsRegion: "eu-west-1",
})

describePg("CausalogAws.wake (#208)", () => {
	it.live("#208: the wake sends each append to its class's queue", () =>
		Effect.gen(function* () {
			const CausalogAws = (yield* Effect.promise(() => import(/* @vite-ignore */ awsEntry))) as typeof import("../Aws.js")

			const cases = [
				{ interactiveTags: ["LoanOpened"], loanGoesTo: "INTERACTIVE" },
				// Second set: no INTERACTIVE tag, so both appends go to NEAR.
				{ interactiveTags: [], loanGoesTo: "NEAR" },
			] as const
			for (const [n, c] of cases.entries()) {
				const sinks = recordingSinks()
				const binding = Layer.succeed(Internal.SQS.QueueSink, sinks.service)
				const tableName = `aws_wake_events_${n}`
				// One stack for the case: the wake and the test declare the same queues in it.
				const stack = stackLayer()
				const wake = typedLayer<Wake>()(
					CausalogAws.wake(model, { interactiveTags: c.interactiveTags, debounce: "200 millis" }).pipe(
						Layer.provide(Layer.mergeAll(binding, stack, RuntimeContext.phantom))
					)
				)

				yield* Effect.gen(function* () {
					const queues = yield* typed<WakeQueues, unknown, Stack>()(CausalogAws.wakeQueues(model))
					const interactive = queues.INTERACTIVE.FQN
					const near = queues.NEAR.FQN
					const sentTo = (fqn: string) => sinks.sent[fqn] ?? []
					const notify = (yield* Wake).notify
					const store = yield* Layer.build(
						Postgres.layerServerless(lending, { tableName, onAppended: notify }).pipe(
							Layer.provide(Layer.effectDiscard(Postgres.migrate({ tableName }))),
							Layer.provide(pgLayer({ maxConnections: 2 }))
						)
					).pipe(Effect.map((context) => Layer.succeedContext(context)))
					/** The signal an append should send: its last event's position, as a signal names it, and its tag. */
					const signalOf = (ids: ReadonlyArray<string>) =>
						Effect.gen(function* () {
							const events = yield* EventStore
							const last = yield* events.getById(ids[ids.length - 1]!)
							return { position: sequencePosition(sequenceOf(last)), tags: [last.tag] }
						}).pipe(Effect.provide(store))
					const run = `${n}-${Date.now()}`

					// A loan: at once on its class's queue.
					const loanIds = yield* EventStore.use((events) =>
						events.append(
							DraftEventChain.make(lending).add("loan", { tag: "LoanOpened", payload: { member: `m-${run}` }, backlinks: {} })
						)
					).pipe(Effect.provide(store))
					const loan = yield* signalOf(loanIds.all)
					if (c.loanGoesTo === "INTERACTIVE") {
						expect(sentTo(interactive).map((message) => decodeSignal(message)), "the loan is on INTERACTIVE at once").toEqual([loan])
						expect(sentTo(near), "and not on NEAR").toEqual([])
					}

					// A book: on NEAR within 1 second, never on INTERACTIVE.
					const bookIds = yield* EventStore.use((events) =>
						events.append(
							DraftEventChain.make(lending).add("book", { tag: "BookAdded", payload: { title: `t-${run}` }, backlinks: {} })
						)
					).pipe(Effect.provide(store))
					const book = yield* signalOf(bookIds.all)
					yield* Effect.sleep("1 second")
					const expectedNear = c.loanGoesTo === "NEAR" ? [loan, book] : [book]
					expect(sentTo(near).map((message) => decodeSignal(message)), `${c.loanGoesTo}: what NEAR was sent`).toEqual(expectedNear)
					expect(sentTo(interactive).map((message) => decodeSignal(message)), `${c.loanGoesTo}: what INTERACTIVE was sent`).toEqual(
						c.loanGoesTo === "INTERACTIVE" ? [loan] : []
					)
				}).pipe(Effect.provide(Layer.mergeAll(wake, stack)), Effect.scoped)
			}
		})
	)
})

describe("CausalogAws.fromSqs (#208)", () => {
	it.effect("#208: an SQS batch becomes wake signals", () =>
		Effect.gen(function* () {
			const CausalogAws = (yield* Effect.promise(() => import(/* @vite-ignore */ awsEntry))) as typeof import("../Aws.js")
			const first = { position: sequencePosition(7), tags: ["LoanOpened"] }
			const second = { position: sequencePosition(12), tags: ["BookAdded", "LoanOpened"] }
			const encode = S.encodeSync(S.fromJsonString(Wake.Signal))
			const event = {
				Records: [
					sqsRecord("message-1", encode(first)),
					sqsRecord("message-2", "not json {"),
					sqsRecord("message-3", encode(second)),
				],
			}

			// The two signals in record order, each with its messageId; the bad body a failed item, not a defect.
			const read = yield* Effect.exit(typed<FromSqs>()(CausalogAws.fromSqs(event)))
			expect(read._tag, "no failure and no defect").toBe("Success")
			if (read._tag !== "Success") return
			expect(read.value.signals).toEqual([
				{ messageId: "message-1", signal: first },
				{ messageId: "message-3", signal: second },
			])
			expect(read.value.failed.map((item) => item.messageId)).toEqual(["message-2"])

			// An event of zero records gives none.
			const none = yield* typed<FromSqs>()(CausalogAws.fromSqs({ Records: [] }))
			expect(none.signals).toEqual([])
			expect(none.failed).toEqual([])
		})
	)
})

// Not a criteria test (#516's review): what wakeQueues declares, read from the stand-in stack.
describe("CausalogAws.wakeQueues (#516)", () => {
	it.effect("each class's queue moves a message to its dead-letter queue after 5 receives", () =>
		Effect.gen(function* () {
			const CausalogAws = yield* Effect.promise(() => import("../Aws.js"))
			const queues = yield* CausalogAws.wakeQueues(model).pipe(Effect.provide(stackLayer()))
			for (const wakeClass of ["INTERACTIVE", "NEAR"] as const) {
				const queue = queues[wakeClass] as unknown as {
					readonly LogicalId: string
					readonly Props: { readonly redrivePolicy?: { readonly maxReceiveCount: number } }
				}
				const deadLetter = queues.deadLetters[wakeClass] as unknown as {
					readonly LogicalId: string
					readonly Props: { readonly messageRetentionPeriod?: unknown }
				}
				expect(queue.LogicalId).toBe(`LendingWake${wakeClass}`)
				expect(queue.Props.redrivePolicy?.maxReceiveCount).toBe(5)
				expect(deadLetter.LogicalId).toBe(`LendingWake${wakeClass}DeadLetter`)
				expect(deadLetter.Props.messageRetentionPeriod).toBe("14 days")
			}
			// The logical ids are stable: another stack declares the same names.
			const again = yield* CausalogAws.wakeQueues(model).pipe(Effect.provide(stackLayer()))
			expect(again.NEAR.FQN).toBe(queues.NEAR.FQN)
		})
	)
})
