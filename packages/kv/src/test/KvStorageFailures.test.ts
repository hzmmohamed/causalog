/**
 * #366 (G3a): the key-value store tells a row it cannot read (`StoredRowUndecodable`, naming its key) from a
 * backing it cannot reach. A backing says "unreachable" or "busy" by throwing the core's own tag, which the store
 * passes through; anything else it throws is `StorageRejected`, with the thrown value as its cause.
 */
import { expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import * as Causalog from "causalog"
import { EventStore } from "causalog"
import { DraftEventChain } from "causalog/store"

import { stressRegistry } from "../../../causalog/src/test/fixtures.js"
import { Kv, ListenableKeyValueStore } from "../index.js"
import type { ListenableKeyValueStore as Backing } from "../index.js"
import { keysFor } from "../Layout.js"

const oneOrg = DraftEventChain.create(stressRegistry).add("org", {
	tag: "Organization",
	payload: {},
	backlinks: {},
	occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1)),
})

/** A backing whose every `get` throws `thrown`. */
const throwingOnGet = (thrown: unknown): Backing => ({
	...ListenableKeyValueStore.memory(),
	get: () => {
		throw thrown
	},
})

/** A store over `backing`, built, then one `getById`: its failure, whether at the build or at the read. */
const failureOfGetById = (backing: Backing, id: string) =>
	Effect.flip(
		Effect.flatMap(EventStore, (store) => store.getById(id)).pipe(
			Effect.provide(Kv.layer(stressRegistry, { store: backing }))
		)
	)

/** The strings an error holds: its message and its own fields. */
const stringsOf = (error: object): ReadonlyArray<string> =>
	[(error as { message?: unknown }).message, ...Object.values(error)].filter(
		(v): v is string => typeof v === "string"
	)

it.effect.fails("#366: a KV store tells a row it cannot read from a backing it cannot reach", () =>
	Effect.gen(function* () {
		// A row that does not decode.
		const backing = ListenableKeyValueStore.memory()
		const { ids } = yield* Effect.flatMap(EventStore, (store) => store.append(oneOrg)).pipe(
			Effect.provide(Kv.layer(stressRegistry, { store: backing }))
		)
		const key = keysFor("causalog:").event(ids.org)
		expect(backing.get(key)).toBeDefined()
		backing.set(key, "not json")
		const undecodable = yield* failureOfGetById(backing, ids.org)
		expect(undecodable._tag).toBe("StoredRowUndecodable")
		expect(stringsOf(undecodable).some((s) => s.includes(key))).toBe(true)

		// A backing that says it cannot be reached, with the core's own tag (P-3).
		// @ts-expect-error #366: not built yet
		const offline = new Causalog.StorageUnreachable({ message: "offline" })
		const unreachable = yield* failureOfGetById(throwingOnGet(offline), ids.org)
		expect(unreachable).toBe(offline)

		// Anything else a backing throws.
		const diskFull = new Error("disk full")
		const rejected = yield* failureOfGetById(throwingOnGet(diskFull), ids.org)
		expect(rejected._tag).toBe("StorageRejected")
		expect(rejected.cause).toBe(diskFull)
	})
)
