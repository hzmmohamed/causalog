/**
 * A read that a read-time backlink migration refuses (an event stored before an
 * added backlink whose `migrate` fails) is a defect of the deployment, as the
 * error catalogue lists it: a command's and a query's procedure answer it as a
 * defect of no detail, and with `debug` as it is.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer, Stream } from "effect"
import { RpcTest } from "effect/rpc"
import { EventStore } from "causalog"
import { BacklinkMigrationThrew, EventStoreReader } from "causalog/store"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { library, libraryRegistry, LoanBook, Titles } from "./fixture.js"

const refused = new BacklinkMigrationThrew({
	eventId: "bloan",
	tag: "BookLoaned",
	key: "branch",
	detail: "the branch list is gone",
})

/** A memory store whose every decoded read fails the migration. */
const unmigratableReads = (() => {
	const memory = Memory.layer(libraryRegistry)
	const failing = {
		query: () => Stream.fail(refused) as never,
		getById: () => Effect.fail(refused) as never,
		findById: () => Effect.fail(refused) as never,
		captureContext: () => Effect.fail(refused) as never,
	}
	return Layer.effectContext(
		Effect.map(Effect.context<Layer.Success<typeof memory>>(), (context) =>
			Context.add(
				Context.add(context, EventStoreReader, { ...Context.get(context, EventStoreReader), ...failing }),
				EventStore,
				{ ...Context.get(context, EventStore), ...failing }
			)
		)
	).pipe(Layer.provide(memory))
})()

type Procedures = Record<string, (input: unknown) => Effect.Effect<unknown, unknown>>
type Watchers = Record<string, (input: unknown) => Stream.Stream<unknown, unknown>>

/** A failed exit's cause: it must be a defect alone, and its text is what a client sees. */
const defectOf = (exit: Exit.Exit<unknown, unknown>): string => {
	expect(Exit.isFailure(exit)).toBe(true)
	if (!Exit.isFailure(exit)) return ""
	expect(Cause.hasFails(exit.cause)).toBe(false)
	expect(Cause.hasDies(exit.cause)).toBe(true)
	return Cause.pretty(exit.cause)
}

/** What a client of `api` sees over RPC of a command, a query and a watch whose reads the migration refuses. */
const seen = (api: Api.Any) =>
	Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(api.group)
		const procedures = client as unknown as Procedures
		const watchers = client as unknown as Watchers
		return {
			command: defectOf(yield* Effect.exit(procedures.LoanBook!({ book: "bbook", member: "bmember" }))),
			query: defectOf(yield* Effect.exit(procedures.Titles!({}))),
			watched: defectOf(yield* Effect.exit(Stream.runCollect(Stream.take(watchers["Titles.watch"]!({ params: {} }), 1)))),
		}
	}).pipe(Effect.scoped, Effect.provide(Api.layerHandlers(api).pipe(Layer.provideMerge(unmigratableReads)) as never))

describe("a read the migration refuses, over the Api", () => {
	it.effect("is a defect of no detail; with debug, the migration's failure", () =>
		Effect.gen(function* () {
			const plain = yield* seen(Api.make(library, { expose: { commands: [LoanBook], queries: [Titles] } }))
			for (const text of [plain.command, plain.query, plain.watched]) {
				expect(text).not.toContain("branch list")
				expect(text).not.toContain("BacklinkMigrationThrew")
			}

			const debug = yield* seen(Api.make(library, { expose: { commands: [LoanBook], queries: [Titles] }, debug: true }))
			for (const text of [debug.command, debug.query, debug.watched]) expect(text).toContain("the branch list is gone")
		})
	)
})
