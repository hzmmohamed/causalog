/**
 * The command pipeline (`CommandBuilder.ts`) behind `Command.make` (AE05):
 * what `execute` returns, the services `handle` reads, requirements and
 * reads, conflicts and retries, and which store errors are defects. The
 * definition object itself is `Command.test.ts`'s.
 */
import { Sequenced } from "../StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, Result, Schema as S, Stream } from "effect"

import * as Actor from "../Actor.js"
import {
	AppendConflicted,
	DEFAULT_REQUIREMENT_CONCURRENCY,
	UndeclaredEventEmitted,
} from "../CommandBuilder.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import {
	PathAgreementViolated,
	DeprecatedEventEmitted,
	EventNotFound,
	BacklinkTagInvalid,
	CausalParentMissing,
	ContextChanged,
	StorageUnreachable,
} from "../StoreErrors.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { MemoryTestLayer, stressRegistry } from "./fixtures.js"

import type { EventId } from "../GraphNode.js"

// Use the stressRegistry from fixtures which has proper versioned events
const { Command, Filter, Id } = Model.kit(stressRegistry)

/**
 * A requirement written as the description the pipeline runs: it reads
 * nothing, and its check is an effect, so these tests can drive the
 * pipeline's scheduling and environment. `Requirement.make` makes a
 * requirement over a query only; this reaches under it, for these tests.
 */
const described = <const Name extends string, const E extends string, const Or extends string = never>(
	name: Name,
	refuses: Requirement.Refuses<E, Or>,
	check: () => Effect.Effect<Requirement.Outcome>
) => {
	const metadata: Requirement.MetadataOf<Name, E, Or> = {
		name,
		description: refuses.description ?? name,
		otherwise: refuses.otherwise,
		or: refuses.or ?? [],
	}
	const definition = {
		_tag: "Requirement" as const,
		name,
		metadata,
		inputSchema: S.Struct({}),
		definition: () =>
			Effect.succeed({
				filters: {},
				validate: () => Effect.map(check(), (outcome): Requirement.Checked => ({ outcome, answer: undefined })),
			}),
		for: (params: {}) => ({ _tag: "BoundRequirement" as const, requirement: definition, params }),
	}
	return definition as unknown as Requirement.Definition<{}, typeof stressRegistry, {}, typeof metadata, undefined>
}

describe("The command pipeline - services and the Actor (T33)", () => {
	class AppActor extends Actor.Service<AppActor>()("AppActor", { app: S.Struct({ userId: S.String }) }) {}

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("a command without services runs with its input alone", () =>
			Effect.gen(function* () {
				const registerOrgCmd = Command.make("RegisterOrg", {
					description: "Registers an organization.",
					offline: true,
					input: { name: S.String },
					emits: ["Organization"],
					handle: (_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
				})

				expect(
					Model.make("Orgs", { events: stressRegistry, commands: [registerOrgCmd], queries: [] }).commands.RegisterOrg
				).toBe(registerOrgCmd)
				const result = yield* registerOrgCmd.execute({ name: "Test Org" })
				expect(result._tag).toBe("Success")
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("the handler reads the Actor with yield*; a requirement does not see it", () =>
			Effect.gen(function* () {
				const seenByRequirement: Array<boolean> = []
				const noActorRule = described(
					"Actor-free",
					{
						otherwise: Requirement.refuse("ActorSeenError", "A requirement saw the Actor."),
						description: "Records whether the Actor is in its context.",
					},
					() =>
						// `serviceOption` needs nothing in the environment, so its type
						// lets a requirement ask; the pipeline removes the slot.
						Effect.map(Effect.serviceOption(Actor.Host.Any), (actor) => {
							seenByRequirement.push(Option.isSome(actor))
							return Option.isNone(actor)
						})
				)

				const cmd = Command.make("OpenOrgAsActor", {
					description: "Opens an organization; replies with who ran it.",
					offline: true,
					input: {},
					requires: () => [noActorRule.for({})],
					emits: ["Organization"],
					reply: S.String,
					handle: (_input, chain) =>
						Effect.gen(function* () {
							const actor = yield* AppActor
							return {
								chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
								reply: actor.kind === "PERSON" ? actor.app.userId : actor.kind,
							}
						}),
				})

				const result = yield* cmd
					.execute({})
					.pipe(Actor.provide(Actor.test({ app: { userId: "user-123" } })))
				expect(result._tag).toBe("Success")
				if (result._tag !== "Success") return
				expect(result.success.reply).toBe("user-123")
				expect(seenByRequirement).toEqual([false])
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("invalid input is a domain outcome, not a failure", () =>
			Effect.gen(function* () {
				const cmd = Command.make("FailCommand", {
					description: "Takes a string.",
					offline: true,
					input: { data: S.String },
					emits: ["Organization"],
					handle: (_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
				})

				const result = yield* Effect.result(cmd.execute({ data: 42 }))

				// Invalid input is a domain outcome: `Result.fail(InputInvalid)` in the
				// success channel (HTTP 400), never an infrastructure failure.
				expect(result._tag).toBe("Success")
				if (result._tag === "Success") {
					expect(result.success._tag).toBe("Failure")
					if (result.success._tag === "Failure") {
						expect(result.success.failure._tag).toBe("InputInvalid")
					}
				}
			})
		)
	)
})

describe("The command pipeline - what execute returns (T32)", () => {
	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("returns the chain's ids, its named ids, the inserted ids and a position", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const cmd = Command.make("OpenOrgWithProject", {
					description: "Opens an organization with a project.",
					offline: true,
					input: {},
					emits: ["Organization", "Project"],
					handle: (_input, chain) =>
						chain
							.add("org", { tag: "Organization", payload: {}, backlinks: {} })
							.add("project", (c) => ({
								tag: "Project",
								payload: {},
								backlinks: { org: c.refs.org },
							})),
				})

				const first = yield* cmd.execute({})
				expect(first._tag).toBe("Success")
				if (first._tag !== "Success") return
				const { ids, all, appended, position, reply } = first.success
				expect(all).toEqual([ids.org, ids.project])
				expect(appended).toEqual(all)
				// The commit token's position: where the append left the store, so a
				// read bounded by it sees the chain and nothing after.
				expect(position).toBe((yield* store.captureContext({})).at)
				expect(reply).toBeUndefined()
				expect(yield* store.getById(ids.project)).toMatchObject({ tag: "Project" })

				// Run again: the same ids, nothing inserted (the chain converged).
				const again = yield* cmd.execute({})
				expect(again._tag).toBe("Success")
				if (again._tag !== "Success") return
				expect(again.success.ids).toEqual(ids)
				expect(again.success.appended).toEqual([])
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("returns the reply the handler produced", () =>
			Effect.gen(function* () {
				const cmd = Command.make("OpenOrgWithReply", {
					description: "Opens an organization; replies with a greeting.",
					offline: true,
					input: { label: S.String },
					emits: ["Organization"],
					reply: S.Struct({ greeting: S.String }),
					handle: (input, chain) => ({
						chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
						reply: { greeting: `hello ${input.label}` },
					}),
				})

				const result = yield* cmd.execute({ label: "org" })
				expect(result._tag).toBe("Success")
				if (result._tag !== "Success") return
				expect(result.success.reply).toEqual({ greeting: "hello org" })
				expect(cmd.replySchema).toBeDefined()
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("a chain with a tag outside emits is a defect, and nothing is appended", () =>
			Effect.gen(function* () {
				const sequenced = yield* Sequenced
				const before = yield* sequenced.head.current
				const cmd = Command.make("SneaksAProject", {
					description: "Declares Organization, appends a Project too.",
					offline: true,
					input: {},
					emits: ["Organization"],
					// The handler's type rejects the undeclared tag (see
					// CommandBuilder.test.types.ts); the cast reaches the runtime check.
					handle: ((_input: unknown, chain: DraftEventChain<typeof stressRegistry, {}, {}>) =>
						chain
							.add("org", { tag: "Organization", payload: {}, backlinks: {} })
							.add("project", (c) => ({
								tag: "Project",
								payload: {},
								backlinks: { org: c.refs.org },
							}))) as never,
				})

				const exit = yield* Effect.exit(cmd.execute({}))
				expect(Exit.isFailure(exit)).toBe(true)
				if (!Exit.isFailure(exit)) return
				const defect = Cause.squash(exit.cause)
				expect(defect).toBeInstanceOf(UndeclaredEventEmitted)
				expect(defect).toMatchObject({
					command: "SneaksAProject",
					tags: ["Project"],
					emits: ["Organization"],
				})
				expect(yield* sequenced.head.current).toBe(before)
			})
		)
	)
})

describe("The command pipeline - execution (T34)", () => {
	type Reg = typeof stressRegistry

	const seedOrg = Effect.gen(function* () {
		const store = yield* EventStore
		const { ids: byName } = yield* store.append(
			DraftEventChain.make(stressRegistry).add("org", {
				tag: "Organization",
				payload: {},
				backlinks: {},
			})
		)
		return byName.org
	})

	const postsOf = (org: string) =>
		makeLineageEventFilter(stressRegistry, "Post", {
			lineage: { Organization: [org as EventId<"Organization">] },
		})

	/** A requirement whose outcome is `outcome`, after `yields` turns of the scheduler. */
	const rule = (
		name: string,
		outcome: Requirement.Outcome,
		options?: {
			readonly yields?: number
			readonly seen?: Array<string>
			readonly or?: ReadonlyArray<Requirement.RefusalClass>
		}
	) =>
		described(
			name,
			{
				otherwise: Requirement.refuse(`${name}Refused`, `${name} refused.`),
				description: `Returns ${String(outcome)}.`,
				...(options?.or === undefined ? {} : { or: options.or }),
			},
			() =>
				Effect.gen(function* () {
					for (let i = 0; i < (options?.yields ?? 0); i++) yield* Effect.yieldNow
					options?.seen?.push(name)
					return outcome
				})
		)

	const openOrg = (_input: unknown, chain: DraftEventChain<Reg, {}, {}>) =>
		chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })

	/** A command that opens an organization once `requires` holds. */
	const opening = (name: string, requires: () => ReadonlyArray<Requirement.AnyBound>) =>
		Command.make(name, {
			description: `${name}: opens an organization.`,
			offline: true,
			input: {},
			requires,
			emits: ["Organization"],
			handle: openOrg,
		})

	const failureOf = <A, E>(result: Result.Result<A, E>): E => {
		expect(result._tag).toBe("Failure")
		return (result as Result.Failure<A, E>).failure
	}

	/** What the command asked the store: captures, and each append's `validatedAgainst`. */
	interface Spied {
		captures: number
		appends: Array<boolean>
	}
	const spyStore = (spied: Spied) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const spy: typeof store = {
				...store,
				captureContext: (filters) => {
					spied.captures += 1
					return store.captureContext(filters)
				},
				append: ((chain: never, options?: { readonly validatedAgainst?: unknown }) => {
					spied.appends.push(options?.validatedAgainst !== undefined)
					return (store.append as (...args: ReadonlyArray<unknown>) => unknown)(chain, options)
				}) as typeof store.append,
			}
			return spy
		})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		it.effect("a rejection comes back through execute, and nothing is appended", () =>
			Effect.gen(function* () {
				const sequenced = yield* Sequenced
				const before = yield* sequenced.head.current
				const closed = rule("Closed", false)
				const cmd = opening("Rejected", () => [closed.for({})])

				const error = failureOf(yield* cmd.execute({}))
				expect(Requirement.isRefusal(error)).toBe(true)
				expect(error).toMatchObject({
					_tag: "ClosedRefused",
					requirement: "Closed",
					message: "Closed refused.",
					others: [],
				})
				expect(yield* sequenced.head.current).toBe(before)
			})
		)

		it.effect("every violation is reported, in declaration order, whatever finishes first", () =>
			Effect.gen(function* () {
				const seen: Array<string> = []
				const slow = rule("Slow", false, { yields: 20, seen })
				const passes = rule("Passes", true, { seen })
				const fast = rule("Fast", new Requirement.Refused({ subjectId: "s-1" }), { seen })
				const cmd = opening("TwoViolations", () => [slow.for({}), passes.for({}), fast.for({})])

				const error = failureOf(yield* cmd.execute({}))
				// The slow one finished last; it is still reported first.
				expect(seen).toEqual(["Passes", "Fast", "Slow"])
				expect(error).toMatchObject({ _tag: "SlowRefused", requirement: "Slow", message: "Slow refused." })
				expect((error as Requirement.Refusal).others).toEqual([
					{ _tag: "FastRefused", requirement: "Fast", message: "Fast refused.", subjectId: "s-1" },
				])
			})
		)

		it.effect("a refusal names one of or, with detail's message; an undeclared one is a defect", () =>
			Effect.gen(function* () {
				const or = [Requirement.refuse("Overbooked", "Too many.")]
				const command = (outcome: Requirement.Outcome) => {
					const capacity = rule("Capacity", outcome, { or })
					return opening("OrRefuses", () => [capacity.for({})])
				}

				const named = failureOf(yield* command(new Requirement.Refused({ name: "Overbooked" })).execute({}))
				expect(named).toMatchObject({ _tag: "Overbooked", requirement: "Capacity", message: "Too many." })
				const said = failureOf(
					yield* command(new Requirement.Refused({ name: "Overbooked", message: "Twelve, of ten." })).execute({})
				)
				expect(said).toMatchObject({ _tag: "Overbooked", message: "Twelve, of ten." })
				const unnamed = failureOf(yield* command(new Requirement.Refused({ message: "Closed today." })).execute({}))
				expect(unnamed).toMatchObject({ _tag: "CapacityRefused", message: "Closed today." })
				expect(command(false).requirementErrors.map((refusal) => [refusal.tag, refusal.defaultMessage])).toEqual([
					["CapacityRefused", "Capacity refused."],
					["Overbooked", "Too many."],
				])

				const exit = yield* Effect.exit(command(new Requirement.Refused({ name: "Undeclared" })).execute({}))
				expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
				expect(String(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause))).toContain(
					"refused with Undeclared"
				)
			})
		)

		it.effect("requirements run at most requirementConcurrency at once (8 by default)", () =>
			Effect.gen(function* () {
				const peak = (limit?: number) =>
					Effect.gen(function* () {
						let running = 0
						let max = 0
						// Twelve requirements: a command lists each at most once.
						const counted = Array.from({ length: 12 }, (_, i) =>
							described(
								`Counted${i}`,
								{
									otherwise: Requirement.refuse("CountedError", "never"),
									description: "Counts the requirements in flight.",
								},
								() =>
									Effect.gen(function* () {
										running += 1
										max = Math.max(max, running)
										for (let i = 0; i < 5; i++) yield* Effect.yieldNow
										running -= 1
										return true
									})
							)
						)
						const cmd = Command.make("ManyRequirements", {
							description: "Lists twelve requirements.",
							offline: true,
							input: {},
							requires: () => counted.map((requirement) => requirement.for({})),
							emits: ["Organization"],
							handle: openOrg,
							...(limit === undefined ? {} : { tuning: { requirementConcurrency: limit } }),
						})
						const result = yield* cmd.execute({})
						expect(result._tag).toBe("Success")
						return max
					})

				expect(yield* peak()).toBe(DEFAULT_REQUIREMENT_CONCURRENCY)
				expect(yield* peak(1)).toBe(1)
				expect(() =>
					Command.make("Bad", {
						description: "Runs no requirement at all.",
						offline: true,
						input: {},
						emits: ["Organization"],
						handle: openOrg,
						tuning: { requirementConcurrency: 0 },
					})
				).toThrow()
			})
		)
	})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		// An event by its id: an `Id.existing` input and a `reads` entry on it.
		const byId = Command.make("ProjectForOrg", {
			description: "Opens a project under an organization it reads by id.",
			offline: true,
			input: { org: Id.existing("Organization") },
			reads: (input) => ({ org: Filter.tag("Organization").only(input.org) }),
			emits: ["Project"],
			handle: (_input, chain, { reads }) =>
				Effect.map(Stream.runCollect(reads.org), ([org]) =>
					chain.add("project", { tag: "Project", payload: {}, backlinks: { org: org!.id } })
				),
		})

		it.effect("a reads entry by id is read inside the captured context", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const spied: Spied = { captures: 0, appends: [] }
				const result = yield* byId
					.execute({ org })
					.pipe(Effect.provideService(EventStore, yield* spyStore(spied)))
				expect(result._tag).toBe("Success")
				// One capture, and the append is checked against it (the read is pinned).
				expect(spied).toEqual({ captures: 1, appends: [true] })
			})
		)

		it.effect("an Id.existing miss, or an event of another tag, is a SchemaError", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const missing = failureOf(yield* byId.execute({ org: "b" + "a".repeat(58) }))
				expect(missing._tag).toBe("InputInvalid")
				expect(String(missing)).toContain("does not exist")

				const org = yield* seedOrg
				const { ids: byName } = yield* store.append(
					DraftEventChain.make(stressRegistry).add("project", {
						tag: "Project",
						payload: {},
						backlinks: { org },
					})
				)
				const wrongTag = failureOf(yield* byId.execute({ org: byName.project }))
				expect(wrongTag._tag).toBe("InputInvalid")
			})
		)

		it.effect("handle gets each reads key's events, as the captured context holds them", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const org = yield* seedOrg
				yield* store.append(
					DraftEventChain.make(stressRegistry)
						.add("a", { tag: "Post", payload: { title: "a" }, backlinks: { org } })
						.add("b", { tag: "Post", payload: { title: "b" }, backlinks: { org } })
				)
				const titles: Array<string> = []
				const cmd = Command.make("ReadsPosts", {
					description: "Reads an organization's posts, then opens a video.",
					offline: true,
					input: { org: Id.existing("Organization") },
					reads: (input) => ({ posts: postsOf(input.org) }),
					emits: ["Video"],
					handle: (input, chain, { reads }) =>
						Effect.map(Stream.runCollect(reads.posts), (posts) => {
							titles.push(...posts.map((post) => post.payload.title))
							return chain.add({ tag: "Video", payload: { url: "v" }, backlinks: { org: input.org } })
						}),
				})
				const result = yield* cmd.execute({ org })
				expect(result._tag).toBe("Success")
				expect([...titles].sort()).toEqual(["a", "b"])
			})
		)

		it.effect("a command that pins nothing skips captureContext and validatedAgainst", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const run = (
					cmd: { readonly execute: (input: unknown) => Effect.Effect<unknown, unknown, EventStore> }
				) =>
					Effect.gen(function* () {
						const spied: Spied = { captures: 0, appends: [] }
						yield* cmd.execute({ org }).pipe(Effect.provideService(EventStore, yield* spyStore(spied)))
						return spied
					})
				const base = {
					description: "Opens an organization.",
					offline: true,
					input: { org: S.String },
					emits: ["Organization" as const],
					handle: openOrg,
				}

				// No reads at all: no capture, nothing to check against.
				expect(yield* run(Command.make("Pins", base))).toEqual({ captures: 0, appends: [false] })
				// Advisory reads only: captured to be read, but checked against nothing.
				expect(
					yield* run(
						Command.make("Pins", {
							...base,
							reads: (input) => ({ posts: postsOf(input.org) }),
							unpinned: { posts: { reason: "display" } },
						})
					)
				).toEqual({ captures: 1, appends: [false] })
				// A pinned read: captured and checked.
				expect(
					yield* run(Command.make("Pins", { ...base, reads: (input) => ({ posts: postsOf(input.org) }) }))
				).toEqual({ captures: 1, appends: [true] })
			})
		)
	})

	/**
	 * A command reading `org`'s posts whose handler, while it still has
	 * `injections` left, appends a post of its own first: the append that
	 * follows conflicts with the context the command captured.
	 */
	let injected = 0
	const racing = (injections: number, runs: { count: number }, retryOnConflict?: number) =>
		Command.make("Racing", {
			description: "Opens a video while another writer races it.",
			offline: true,
			input: { org: S.String },
			reads: (input) => ({ posts: postsOf(input.org) }),
			emits: ["Video"],
			handle: (input, chain) =>
				Effect.gen(function* () {
					runs.count += 1
					const org = input.org as EventId<"Organization">
					if (runs.count <= injections) {
						const store = yield* EventStore
						yield* Effect.orDie(
							store.append(
								DraftEventChain.make(stressRegistry).add({
									tag: "Post",
									// Unique: an equal post would converge with an earlier test's.
									payload: { title: `concurrent ${(injected += 1)}` },
									backlinks: { org },
								})
							)
						)
					}
					return chain.add({ tag: "Video", payload: { url: "v" }, backlinks: { org } })
				}),
			...(retryOnConflict === undefined ? {} : { retryOnConflict }),
		})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		it.effect("a conflict is an AppendConflicted that names the command and its reads", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const runs = { count: 0 }
				const error = failureOf(yield* racing(1, runs).execute({ org }))
				expect(error).toBeInstanceOf(AppendConflicted)
				expect(error).toMatchObject({ _tag: "AppendConflicted", command: "Racing", attempts: 1, reads: ["posts"] })
				expect(error.message).toContain("run the command again")
				expect(runs.count).toBe(1)
			})
		)

		it.effect("a conflict names a read the command did not declare by the key the store gave", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const store = yield* EventStore
				// A store whose conflict names the command's one read (by its position) and a key the command never
				// captured: the first is named as the command declares it, the second as the store gave it.
				const conflicting: typeof store = {
					...store,
					append: (() =>
						Effect.fail(
							new ContextChanged({ reads: ["0", "unknown"], expectedSequence: 1, actualSequence: 2 })
						)) as unknown as typeof store.append,
				}
				const runs = { count: 0 }
				const error = failureOf(
					yield* racing(0, runs).execute({ org }).pipe(Effect.provideService(EventStore, conflicting))
				)
				expect(error).toMatchObject({ _tag: "AppendConflicted", attempts: 1, reads: ["posts", "unknown"] })
			})
		)

		it.effect("with retryOnConflict: 2, the pipeline runs again and succeeds", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const runs = { count: 0 }
				const result = yield* racing(1, runs, 2).execute({ org })
				expect(result._tag).toBe("Success")
				expect(runs.count).toBe(2)
			})
		)

		it.effect("the retries are bounded: past them the conflict is the outcome", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const runs = { count: 0 }
				const error = failureOf(yield* racing(3, runs, 2).execute({ org }))
				expect(error).toMatchObject({ _tag: "AppendConflicted", attempts: 3 })
				expect(runs.count).toBe(3)
			})
		)
	})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		const defects = [
			new CausalParentMissing({ id: "p" }),
			new BacklinkTagInvalid({
				eventTag: "Project",
				backlinkKey: "org",
				targetId: "t",
				actualTag: "Video",
				expectedTags: ["Organization"],
			}),
			new PathAgreementViolated({ violations: [] }),
			new EventNotFound({ id: "e" }),
			new DeprecatedEventEmitted({ tag: "Organization", reason: "r", supersededBy: [] }),
		]
		const failingAppend = (error: unknown) =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const failing: typeof store = {
					...store,
					append: (() => Effect.fail(error)) as unknown as typeof store.append,
				}
				return failing
			})
		const cmd = opening("Appends", () => [])

		for (const defect of defects) {
			it.effect(`${defect._tag} from the store is a defect`, () =>
				Effect.gen(function* () {
					const exit = yield* Effect.exit(
						cmd.execute({}).pipe(Effect.provideService(EventStore, yield* failingAppend(defect)))
					)
					expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
					expect(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause)).toBe(defect)
				})
			)
		}

		it.effect("a storage failure stays in the error channel", () =>
			Effect.gen(function* () {
				const error = new StorageUnreachable({ message: "down" })
				const exit = yield* Effect.exit(
					cmd.execute({}).pipe(Effect.provideService(EventStore, yield* failingAppend(error)))
				)
				expect(Exit.isFailure(exit) && !Cause.hasDies(exit.cause)).toBe(true)
				expect(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause)).toBe(error)
			})
		)
	})
})
