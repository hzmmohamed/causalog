// #211 (L15): the CloudWatch alarms on the wake's queues. `CausalogAws.alarms(model)` declares them in a stand-in
// stack, as `AwsWake.test.ts`'s `wakeQueues` test does; the test reads what was declared from the stack's resources.
// An alarm names its queue through an alchemy Output (the queue's name is known only at deploy), so the test evaluates
// each dimension against stand-in attributes of the declared queues and compares it with the queue `wakeQueues(model)`
// declares. No AWS account is used: an alarm firing in one is the owner's check.
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Schema as S } from "effect"
import { Model, Registry } from "causalog"

import * as CausalogAws from "../Aws.js"
import { InMemoryState, Output, Stack } from "../internal/alchemy.js"

/** A checkpoint on what the call returns: until it exists it is marked, and the type keeps the test's own. */
const typed =
	<A, E = unknown, R = never>() =>
	(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		effect

const lending = Registry.define({
	Lending: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		LoanOpened: { payload: { member: S.String }, oneFactPer: ["member"] },
	},
})
const Lending = Model.make("Lending", { events: lending, commands: [], queries: [] })

const counting = Registry.define({ Counting: { Counted: { payload: { n: S.Number }, oneFactPer: ["n"] } } })
const Counter = Model.make("Counter", { events: counting, commands: [], queries: [] })

/** A stack to declare the resources in; `resources` is what was declared, by logical id. */
const stackOf = () => {
	const stack: Stack["Service"] = { name: "Test", stage: "test", resources: {}, bindings: {}, actions: {} }
	return { resources: stack.resources as Record<string, Declared>, layer: Layer.succeed(Stack, stack) }
}

/** A declared resource, as the stand-in stack holds it. */
interface Declared {
	readonly Type: string
	readonly FQN: string
	readonly LogicalId: string
	readonly Props: Record<string, unknown>
}

/** A CloudWatch alarm's props that the criteria name (`PutMetricAlarm`'s input). */
interface AlarmProps {
	readonly Namespace?: string
	readonly MetricName?: string
	readonly Dimensions?: ReadonlyArray<{ readonly Name: string; readonly Value: unknown }>
	readonly Statistic?: string
	readonly Period?: number
	readonly EvaluationPeriods?: number
	readonly DatapointsToAlarm?: number
	readonly Threshold?: number
	readonly ComparisonOperator?: string
	readonly TreatMissingData?: string
	readonly AlarmActions?: ReadonlyArray<string>
	readonly OKActions?: ReadonlyArray<string>
}

/** An alarm read from the stack: its logical id, its props, and the FQN of the queue its dimension names. */
interface ReadAlarm {
	readonly logicalId: string
	readonly props: AlarmProps
	readonly queue: string
}

const ageMetric = "ApproximateAgeOfOldestMessage"
const visibleMetric = "ApproximateNumberOfMessagesVisible"

/**
 * The alarms the stack holds, each with the queue its `QueueName` dimension names: the dimension is evaluated with
 * every declared resource's `queueName` set to `name:<FQN>`, so it reads back the FQN of the queue it refers to.
 */
const alarmsIn = (resources: Record<string, Declared>) =>
	Effect.gen(function* () {
		const upstream: Record<string, unknown> = {}
		for (const resource of Object.values(resources)) upstream[resource.FQN] = { queueName: `name:${resource.FQN}` }
		const read: Array<ReadAlarm> = []
		for (const resource of Object.values(resources)) {
			if (resource.Type !== "AWS.CloudWatch.Alarm") continue
			const props = resource.Props as AlarmProps
			expect(props.Namespace, `${resource.LogicalId}: an SQS metric`).toBe("AWS/SQS")
			const dimensions = props.Dimensions ?? []
			expect(dimensions.map((d) => d.Name), `${resource.LogicalId}: one dimension, the queue's name`).toEqual(["QueueName"])
			const named = yield* Output.evaluate(dimensions[0]!.Value, upstream).pipe(Effect.provide(InMemoryState.inMemoryState()))
			expect(String(named), `${resource.LogicalId}: names a declared queue`).toMatch(/^name:/)
			read.push({ logicalId: resource.LogicalId, props, queue: String(named).slice("name:".length) })
		}
		return read
	})

/** Whether the alarm's comparison fires on `value`. */
const fires = (props: AlarmProps, value: number) => {
	const threshold = props.Threshold ?? Number.NaN
	switch (props.ComparisonOperator) {
		case "GreaterThanThreshold":
			return value > threshold
		case "GreaterThanOrEqualToThreshold":
			return value >= threshold
		case "LessThanThreshold":
			return value < threshold
		case "LessThanOrEqualToThreshold":
			return value <= threshold
		default:
			return false
	}
}

const classes = ["INTERACTIVE", "NEAR", "ANALYTIC"] as const

/** The default age limit of each class's oldest message, in seconds. */
const defaultAge = { INTERACTIVE: 60, NEAR: 60, ANALYTIC: 180 } as const

/**
 * Checks the six alarms of `model` among `alarms`: an age alarm on each class's queue and a dead-letter alarm on its
 * dead-letter queue, with `age` the expected threshold of each class's age alarm. Returns the six.
 */
const checkSix = (
	model: Model.Model,
	queues: CausalogAws.WakeQueues,
	alarms: ReadonlyArray<ReadAlarm>,
	age: Record<(typeof classes)[number], number>
) => {
	const own = alarms.filter((alarm) => alarm.logicalId.startsWith(model.name))
	expect(own, `${model.name}: six alarms, with logical ids made from its name`).toHaveLength(6)
	for (const wakeClass of classes) {
		const queue = queues[wakeClass].FQN
		const deadLetter = queues.deadLetters[wakeClass].FQN
		const onAge = own.filter((alarm) => alarm.queue === queue)
		expect(onAge, `${model.name} ${wakeClass}: one alarm on its queue`).toHaveLength(1)
		const ageAlarm = onAge[0]!.props
		expect(ageAlarm.MetricName, `${model.name} ${wakeClass}: on its oldest message`).toBe(ageMetric)
		expect(ageAlarm.Statistic, `${model.name} ${wakeClass}: the maximum`).toBe("Maximum")
		expect(ageAlarm.Period, `${model.name} ${wakeClass}: 60-second periods`).toBe(60)
		expect(ageAlarm.EvaluationPeriods, `${model.name} ${wakeClass}: 2 periods in a row`).toBe(2)
		expect(ageAlarm.DatapointsToAlarm ?? ageAlarm.EvaluationPeriods, `${model.name} ${wakeClass}: both periods breach`).toBe(2)
		expect(ageAlarm.ComparisonOperator, `${model.name} ${wakeClass}: above the limit`).toBe("GreaterThanThreshold")
		expect(ageAlarm.Threshold, `${model.name} ${wakeClass}: the limit in seconds`).toBe(age[wakeClass])
		expect(ageAlarm.TreatMissingData, `${model.name} ${wakeClass}: missing data is not breaching`).toBe("notBreaching")

		const onDeadLetters = own.filter((alarm) => alarm.queue === deadLetter)
		expect(onDeadLetters, `${model.name} ${wakeClass}: one alarm on its dead-letter queue`).toHaveLength(1)
		const deadLetterAlarm = onDeadLetters[0]!.props
		expect(deadLetterAlarm.MetricName, `${model.name} ${wakeClass}: on its dead letters`).toBe(visibleMetric)
		expect(fires(deadLetterAlarm, 0), `${model.name} ${wakeClass}: no dead letter, no alarm`).toBe(false)
		expect(fires(deadLetterAlarm, 1), `${model.name} ${wakeClass}: one dead letter fires it`).toBe(true)
		expect(deadLetterAlarm.TreatMissingData, `${model.name} ${wakeClass}: missing data is not breaching`).toBe("notBreaching")
	}
	return own
}

/** The message of a failed exit's cause, or "succeeded". */
const messageOf = (exit: Exit.Exit<unknown, unknown>) => {
	if (Exit.isSuccess(exit)) return "succeeded"
	const error = Cause.squash(exit.cause)
	return error instanceof Error ? error.message : String(error)
}

describe("CausalogAws.alarms (#211)", () => {
	it.effect("#211: each wake queue gets an alarm on its oldest message and one on its dead letters", () =>
		Effect.gen(function* () {
			// Two models in one stack: each gets six alarms of its own.
			const stack = stackOf()
			const ids = yield* Effect.gen(function* () {
				const lendingQueues = yield* CausalogAws.wakeQueues(Lending)
				const counterQueues = yield* CausalogAws.wakeQueues(Counter)
				yield* typed<unknown, never, Stack>()(CausalogAws.alarms(Lending))
				yield* typed<unknown, never, Stack>()(CausalogAws.alarms(Counter))
				const alarms = yield* alarmsIn(stack.resources)
				expect(alarms, "twelve alarms in all").toHaveLength(12)
				const lendingAlarms = checkSix(Lending, lendingQueues, alarms, defaultAge)
				const counterAlarms = checkSix(Counter, counterQueues, alarms, defaultAge)
				const all = [...lendingAlarms, ...counterAlarms].map((alarm) => alarm.logicalId)
				expect(new Set(all).size, "no two alarms share a logical id").toBe(12)
				return lendingAlarms.map((alarm) => alarm.logicalId).sort()
			}).pipe(Effect.provide(stack.layer))

			// The logical ids are stable: another stack declares the same ones.
			const again = stackOf()
			yield* Effect.gen(function* () {
				yield* typed<unknown, never, Stack>()(CausalogAws.alarms(Lending))
			}).pipe(Effect.provide(again.layer))
			const declaredAgain = Object.values(again.resources)
				.filter((resource) => resource.Type === "AWS.CloudWatch.Alarm")
				.map((resource) => resource.LogicalId)
				.sort()
			expect(declaredAgain, "the same logical ids in another stack").toEqual(ids)
		})
	)

	it.effect("#211: the alarms take their thresholds and who to tell from the options", () =>
		Effect.gen(function* () {
			const topicArn = "arn:aws:sns:eu-west-1:000000000000:causalog-alarms"

			// notify and a longer NEAR age: every alarm tells the topic when it fires and when it clears.
			const told = stackOf()
			yield* Effect.gen(function* () {
				const queues = yield* CausalogAws.wakeQueues(Lending)
				yield* typed<unknown, never, Stack>()(CausalogAws.alarms(Lending, { notify: [topicArn], age: { NEAR: "5 minutes" } }))
				const alarms = checkSix(Lending, queues, yield* alarmsIn(told.resources), { ...defaultAge, NEAR: 300 })
				for (const alarm of alarms) {
					expect(alarm.props.AlarmActions, `${alarm.logicalId}: the topic when it fires`).toEqual([topicArn])
					expect(alarm.props.OKActions, `${alarm.logicalId}: the topic when it clears`).toEqual([topicArn])
				}
			}).pipe(Effect.provide(told.layer))

			// Without notify: the default ages, and no alarm has an action.
			const quiet = stackOf()
			yield* Effect.gen(function* () {
				const queues = yield* CausalogAws.wakeQueues(Lending)
				yield* typed<unknown, never, Stack>()(CausalogAws.alarms(Lending))
				const alarms = checkSix(Lending, queues, yield* alarmsIn(quiet.resources), defaultAge)
				for (const alarm of alarms) {
					expect(alarm.props.AlarmActions ?? [], `${alarm.logicalId}: no action when it fires`).toEqual([])
					expect(alarm.props.OKActions ?? [], `${alarm.logicalId}: no action when it clears`).toEqual([])
				}
			}).pipe(Effect.provide(quiet.layer))

			// An age below a minute: SQS reports the age once a minute, so the call fails while the stack is built.
			const tooSoon = stackOf()
			const refusing = Effect.suspend(() => typed<unknown, unknown, Stack>()(CausalogAws.alarms(Lending, { age: { NEAR: "10 seconds" } })))
			const refused = yield* Effect.exit(refusing.pipe(Effect.provide(tooSoon.layer)))
			expect(Exit.isFailure(refused), "an age below a minute is refused").toBe(true)
			expect(messageOf(refused), "the message says SQS reports the age once a minute").toMatch(/SQS/)
			expect(messageOf(refused)).toMatch(/once a minute/i)
		})
	)
})

describe("CausalogAws.alarms: the dead-letter limit", () => {
	it.effect("a class's dead-letter alarm fires at the limit given, and the others at 1", () =>
		Effect.gen(function* () {
			const stack = stackOf()
			yield* Effect.gen(function* () {
				const queues = yield* CausalogAws.wakeQueues(Lending)
				const declared = yield* CausalogAws.alarms(Lending, { deadLetters: { ANALYTIC: 10 } })
				const alarms = yield* alarmsIn(stack.resources)
				expect(alarms, "still six").toHaveLength(6)
				const onDeadLetters = (wakeClass: (typeof classes)[number]) =>
					alarms.find((alarm) => alarm.queue === queues.deadLetters[wakeClass].FQN)!.props
				expect(fires(onDeadLetters("ANALYTIC"), 9), "ANALYTIC: 9 dead letters do not fire it").toBe(false)
				expect(fires(onDeadLetters("ANALYTIC"), 10), "ANALYTIC: 10 fire it").toBe(true)
				expect(fires(onDeadLetters("NEAR"), 1), "NEAR: still 1").toBe(true)
				expect(fires(onDeadLetters("INTERACTIVE"), 1), "INTERACTIVE: still 1").toBe(true)
				// What the call returns is what it declared, in the shape of the queues.
				expect(declared.deadLetters.ANALYTIC.LogicalId).toBe("LendingWakeANALYTICDeadLetters")
				expect(declared.NEAR.LogicalId).toBe("LendingWakeNEARAge")
			}).pipe(Effect.provide(stack.layer))
		})
	)

	it.effect("a dead-letter limit that isn't a whole number of at least 1 is refused", () =>
		Effect.gen(function* () {
			for (const limit of [0, 1.5]) {
				const refused = yield* Effect.exit(
					CausalogAws.alarms(Lending, { deadLetters: { NEAR: limit } }).pipe(Effect.provide(stackOf().layer))
				)
				expect(Exit.isFailure(refused), `${limit} is refused`).toBe(true)
				expect(messageOf(refused)).toMatch(/dead-letter limit/)
			}
		})
	)
})
