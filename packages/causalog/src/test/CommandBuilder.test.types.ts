/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for the command pipeline behind `Command.make` (AE05): for T32, a
// handler's chain appends only tags in `emits`, and `execute` returns the
// chain's names typed; for T33, the services `handle` reads join what running
// the command needs, and a requirement reads none; for T34, `handle`'s reads
// are typed by their filters and a requirement's facts reader reads only by id.
// Checked by `pnpm typecheck`.

import { Effect, Schema as S, Stream } from "effect"

import * as Actor from "../Actor.js"

import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { EventStoreReader } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"

import type { CommandSuccess } from "../CommandBuilder.js"
import type { FactReader, RequirementDescription } from "../CommandRegistry.js"
import type { StoredEvent } from "../Event.js"
import type { EventStore } from "../EventStore.js"
import type { EventId } from "../GraphNode.js"
import type { Position } from "../Position.js"

const registry = stressRegistry
const { Command } = Model.kit(stressRegistry)

// A named node with an undeclared tag does not compile.
Command.make("NamedUndeclared", {
	description: "Declares Organization only.",
	offline: true,
	input: {},
	emits: ["Organization"],
	handle: (_input, chain) =>
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			// @ts-expect-error -- "Project" is not in emits: refused at the add that writes it
			.add("project", (c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } })),
})

// An anonymous node with an undeclared tag does not compile.
Command.make("AnonymousUndeclared", {
	description: "Declares Organization only.",
	offline: true,
	input: {},
	emits: ["Organization"],
	handle: (_input, chain) =>
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			// @ts-expect-error -- "Project" is not in emits: refused at the add that writes it
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } })),
})

// Declared tags compile, and the result's ids are typed by the chain.
const declared = Command.make("Declared", {
	description: "Opens an organization with a project.",
	offline: true,
	input: {},
	emits: ["Organization", "Project"],
	handle: (_input, chain) =>
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } })),
})

declare const success: Extract<
	ReturnType<typeof declared.execute> extends import("effect").Effect.Effect<infer A, any, any>
		? A
		: never,
	{ _tag: "Success" }
>["success"]
const orgId: EventId<"Organization"> = success.ids.org
const position: Position = success.position
const noReply: undefined = success.reply
// @ts-expect-error -- the chain names no "project" node
void success.ids.project
void orgId
void position
void noReply

// With `reply` the handler returns `{ chain, reply }` and the reply is typed.
const withReply = Command.make("WithReply", {
	description: "Opens an organization; replies with a link.",
	offline: true,
	input: {},
	emits: ["Organization"],
	reply: S.Struct({ url: S.String }),
	handle: (_input, chain) => ({
		chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
		reply: { url: "https://example.com" },
	}),
})
declare const replied: CommandSuccess<typeof stressRegistry, { org: "Organization" }, { url: string }>
const url: string = replied.reply.url
void url
void withReply

// A reply of the wrong shape does not compile.
Command.make("WrongReply", {
	description: "Replies with a number where a string is declared.",
	offline: true,
	input: {},
	emits: ["Organization"],
	reply: S.Struct({ url: S.String }),
	handle: (_input, chain) => ({
		chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
		// @ts-expect-error -- reply.url must be a string
		reply: { url: 1 },
	}),
})

// An undeclared tag behind a reply does not compile either.
Command.make("ReplyUndeclared", {
	description: "Declares Organization only, replies.",
	offline: true,
	input: {},
	emits: ["Organization"],
	reply: S.Struct({ url: S.String }),
	handle: (_input, chain) => ({
		chain: chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			// @ts-expect-error -- "Project" is not in emits: refused at the add that writes it
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } })),
		reply: { url: "x" },
	}),
})

// T33: a command whose `handle` reads the Actor has it in its environment, so
// running it without providing the Actor does not compile.
class AppActor extends Actor.Service<AppActor>()("AppActor", { app: S.Struct({ userId: S.String }) }) {}
const asActor = Command.make("AsActor", {
	description: "Opens an organization as the Actor.",
	offline: true,
	input: {},
	emits: ["Organization"],
	handle: (_input, chain) =>
		Effect.gen(function* () {
			const actor = yield* AppActor
			// I02: the application's type is the `app` field of a person; the
			// command reads how the actor authenticated.
			const strength: Actor.Strength = actor.authentication.strength
			const userId: string | undefined = actor.kind === "PERSON" ? actor.app.userId : undefined
			// @ts-expect-error -- `app` is the application's type only on a person
			const unnarrowed: string = actor.app.userId
			void strength
			void userId
			void unnarrowed
			return chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
		}),
})

// @ts-expect-error -- the Actor is not provided
const withoutActor: Effect.Effect<unknown, unknown, EventStore> = asActor.execute({})
const withActor: Effect.Effect<unknown, unknown, EventStore> = asActor
	.execute({})
	.pipe(Actor.provide(Actor.test({ app: { userId: "u-1" } })))
void withoutActor
void withActor

// A requirement cannot read the Actor: what it checks runs with no services.
const checksWithActor: RequirementDescription<{}, typeof registry, {}>["definition"] = () =>
	// @ts-expect-error -- a requirement's environment has no Actor
	Effect.succeed({
		filters: {},
		validate: () =>
			Effect.gen(function* () {
				yield* AppActor
				return { outcome: true, answer: undefined }
			}),
	})
void checksWithActor

// A requirement is made over a query: without `over`, `make` does not compile.
const withoutQuery = () =>
	// @ts-expect-error -- no form of make takes a requirement without `over`
	Requirement.make(registry, "NoQuery", { otherwise: Requirement.refuse("NoQueryError", "") })
void withoutQuery

// T34: `handle`'s reads are typed by their filters, under their keys.
const postsOf = (org: string) =>
	makeLineageEventFilter(stressRegistry, "Post", {
		lineage: { Organization: [org as EventId<"Organization">] },
	})
Command.make("ReadsTyped", {
	description: "Reads an organization's posts.",
	offline: true,
	input: { org: S.String },
	reads: (input) => ({ posts: postsOf(input.org) }),
	emits: ["Organization"],
	handle: (_input, chain, { reads }) => {
		const posts: Stream.Stream<StoredEvent<typeof stressRegistry, "Post">> = reads.posts
		void posts
		// @ts-expect-error -- no read under "videos"
		void reads.videos
		return chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
	},
})

// T34 (B-14): the facts a requirement's definition is given read only events by id and their backlinks.
declare const facts: FactReader<typeof registry>
const readsFacts = Effect.orDie(
	Effect.gen(function* () {
		const node = yield* facts.getById("p-1", "Project")
		const org = yield* facts.follow(node, "org")
		const orgId: string = org.id
		// @ts-expect-error -- no query through the facts reader
		void facts.query
		// @ts-expect-error -- no captureContext either
		void facts.captureContext
		return postsOf(orgId)
	})
)
void readsFacts

// The full reader is not in a definition's environment.
const readsReader: RequirementDescription<{}, typeof registry, {}>["definition"] = () =>
	// @ts-expect-error -- the full reader is not in a definition's environment
	Effect.gen(function* () {
		const reader = yield* EventStoreReader
		void reader
		return {
			filters: {},
			validate: () => Effect.succeed({ outcome: true, answer: undefined }),
		}
	})
void readsReader
