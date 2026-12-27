import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema as S, Stream } from "effect"

import { EventStore, Model, Registry, Requirement } from "causalog"
import { DraftEventChain, makeLineageEventFilter } from "causalog/store"
import type { EventIdBrand } from "causalog"

import type { ConformanceStore } from "./store.js"

/**
 * The command pipeline on the store: a command's reads come from the
 * context it captured, its append is checked against that context, a writer
 * that lands in between is a conflict (the store's `ContextChanged`, retried
 * when the command asks; past its retries the command's `AppendConflicted`),
 * an advisory read never conflicts, and a refused command appends nothing. `CommandBuilder.test.ts` covers the pipeline on the memory store;
 * these are its store-facing cases, run on every store.
 */
const commandRegistry = Registry.define({
	Test: {
		Account: { payload: { name: S.String }, oneFactPer: ["name"] },
		Report: { payload: { title: S.String }, backlinks: { account: "Account" }, oneFactPer: ["title", "account"] },
		Work: { payload: { name: S.String }, backlinks: { assignee: "Account" }, oneFactPer: ["name", "assignee"] },
	},
})

const { Command, Filter, Id, Query } = Model.kit(commandRegistry)

/** An account's reports: what the always-refusing requirement is over. */
const AccountReports = Query.make("AccountReports", {
	description: "An account's reports.",
	params: { account: Id("Account") },
	sources: ({ account }) => Filter.tag("Report").tracesTo(account, { via: "account" }),
	fold: (f) => f.reduce(0, (count) => count + 1),
})

/** Unique names: a store that keeps one backing across cases sees distinct events. */
let counter = 0
const unique = (name: string) => `${name} ${(counter += 1)}`

const failureOf = <A, E>(result: Result.Result<A, E>): E => {
	expect(result._tag).toBe("Failure")
	return (result as Result.Failure<A, E>).failure
}

export const describeCommandContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: commands`, () => {
		const provide = <A, E>(effect: Effect.Effect<A, E, EventStore>) =>
			effect.pipe(Effect.provide(subject.layer(commandRegistry)))

		const seed = Effect.gen(function* () {
			const store = yield* EventStore
			const { ids } = yield* store.append(
				DraftEventChain.create(commandRegistry)
					.add("account", { tag: "Account", payload: { name: unique("account") }, backlinks: {} })
					.add("report", (ctx) => ({
						tag: "Report",
						payload: { title: unique("seeded") },
						backlinks: { account: ctx.refs.account },
					}))
			)
			return ids.account
		})

		const report = (account: EventIdBrand<"Account">) =>
			Effect.flatMap(EventStore, (store) =>
				Effect.orDie(
					store.append(
						DraftEventChain.create(commandRegistry).add({
							tag: "Report",
							payload: { title: unique("concurrent") },
							backlinks: { account },
						})
					)
				)
			)

		const reportsOf = (account: string) =>
			makeLineageEventFilter(commandRegistry, "Report", {
				lineage: { Account: [account as EventIdBrand<"Account">] },
			})
		const worksOf = (account: string) =>
			makeLineageEventFilter(commandRegistry, "Work", {
				lineage: { Account: [account as EventIdBrand<"Account">] },
			})

		/**
		 * Reads the account's reports and assigns it a work; while it has
		 * `injections` left, its handler first appends a report of its own, so
		 * the append that follows lands after a match of the context.
		 */
		const assigning = (
			runs: { count: number; seen: Array<number> },
			injections: number,
			options: { readonly retryOnConflict?: number; readonly advisory?: boolean } = {}
		) =>
			Command.make("AssignWork", {
				description: "Assigns a work to an account after reading its reports.",
				offline: true,
				input: { account: S.String },
				reads: (input) => ({ reports: reportsOf(input.account) }),
				emits: ["Work"],
				handle: (input, chain, { reads }) =>
					Effect.gen(function* () {
						runs.count += 1
						runs.seen.push((yield* Stream.runCollect(reads.reports)).length)
						const account = input.account as EventIdBrand<"Account">
						if (runs.count <= injections) yield* report(account)
						return chain.add({ tag: "Work", payload: { name: unique("work") }, backlinks: { assignee: account } })
					}),
				...(options.retryOnConflict === undefined ? {} : { retryOnConflict: options.retryOnConflict }),
				...(options.advisory === true ? { advisory: { reports: { reason: "test: shown, never relied on" } } } : {}),
			})

		it.effect("a command appends its chain and answers with a position of this store", () =>
			provide(
				Effect.gen(function* () {
					const store = yield* EventStore
					const account = yield* seed
					const runs = { count: 0, seen: [] as Array<number> }
					const result = yield* assigning(runs, 0).execute({ account })
					expect(result._tag).toBe("Success")
					if (result._tag !== "Success") return
					// The handler read the seeded report inside the context.
					expect(runs).toEqual({ count: 1, seen: [1] })
					expect(yield* store.count(worksOf(account), { upTo: result.success.position })).toBe(1)
				})
			)
		)

		it.effect("a writer landing between the capture and the append is an AppendConflicted", () =>
			provide(
				Effect.gen(function* () {
					const store = yield* EventStore
					const account = yield* seed
					const runs = { count: 0, seen: [] as Array<number> }
					const error = failureOf(yield* assigning(runs, 1).execute({ account }))
					expect(error).toMatchObject({ _tag: "AppendConflicted", attempts: 1 })
					expect(runs.count).toBe(1)
					expect(yield* store.count(worksOf(account))).toBe(0)
				})
			)
		)

		it.effect("with retryOnConflict the pipeline captures again, reads the writer's event and appends", () =>
			provide(
				Effect.gen(function* () {
					const store = yield* EventStore
					const account = yield* seed
					const runs = { count: 0, seen: [] as Array<number> }
					const result = yield* assigning(runs, 1, { retryOnConflict: 2 }).execute({ account })
					expect(result._tag).toBe("Success")
					// The second run's context holds the concurrent report.
					expect(runs).toEqual({ count: 2, seen: [1, 2] })
					expect(yield* store.count(worksOf(account))).toBe(1)
				})
			)
		)

		it.effect("past its retries the conflict is the outcome", () =>
			provide(
				Effect.gen(function* () {
					const account = yield* seed
					const runs = { count: 0, seen: [] as Array<number> }
					const error = failureOf(yield* assigning(runs, 3, { retryOnConflict: 2 }).execute({ account }))
					expect(error).toMatchObject({ _tag: "AppendConflicted", attempts: 3 })
					expect(runs.count).toBe(3)
				})
			)
		)

		it.effect("an advisory read does not conflict with a writer landing in between", () =>
			provide(
				Effect.gen(function* () {
					const account = yield* seed
					const runs = { count: 0, seen: [] as Array<number> }
					const result = yield* assigning(runs, 1, { advisory: true }).execute({ account })
					expect(result._tag).toBe("Success")
					expect(runs.count).toBe(1)
				})
			)
		)

		it.effect("a refused command appends nothing", () =>
			provide(
				Effect.gen(function* () {
					const store = yield* EventStore
					const account = yield* seed
					const closed = Requirement.make(commandRegistry, "Closed", {
						over: AccountReports,
						holds: () => false,
						otherwise: Requirement.refuse("AccountClosed", "Closed refused."),
						description: "Always refuses.",
					})
					const cmd = Command.make("AssignWhenOpen", {
						description: "Assigns a work once the requirement holds.",
						offline: true,
						input: { account: S.String },
						requires: (input) => [closed.for({ account: input.account as EventIdBrand<"Account"> })],
						emits: ["Work"],
						handle: (input, chain) =>
							chain.add({
								tag: "Work",
								payload: { name: unique("refused") },
								backlinks: { assignee: input.account as EventIdBrand<"Account"> },
							}),
					})
					const error = failureOf(yield* cmd.execute({ account }))
					expect(error).toMatchObject({ _tag: "AccountClosed", requirement: "Closed", others: [] })
					expect(yield* store.count(worksOf(account))).toBe(0)
				})
			)
		)
	})
