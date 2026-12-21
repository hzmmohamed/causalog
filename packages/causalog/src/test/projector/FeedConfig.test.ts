/**
 * #199 (T39-3): `Feed.layerConfig`, the feed's optional reader of its options from Effect `Config`, under `feed`
 * with the option names as keys. Observed as Feed.test.ts observes a feed over the memory store: the window it
 * keeps, and where a take is served from. No environment variable is read: a planted `FEED_WINDOW_EVENTS` changes
 * nothing.
 */
import { sequenceOf } from "../../Position.js"
import { describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Context, DateTime, Effect, Layer, Schema as S, SubscriptionRef } from "effect"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../../DraftEventChain.js"
import * as Registry from "../../Registry.js"
import { EventStore } from "../../EventStore.js"
import type { EventStoreReader } from "../../EventStore.js"
import { Memory } from "../../memory.js"
import type { Sequenced } from "../../StoreCapabilities.js"
import * as Feed from "../../projector/Feed.js"

const registry = Registry.define({
	T: {
		A: { payload: { n: S.Number }, oneFactPer: ["n"] },
		B: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

const base = DateTime.makeUnsafe("2026-10-15T00:00:00Z")

const appendMany = (from: number, count: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.concat(
				Arr.map(Arr.range(from, from + count - 1), (i) =>
					DraftEventChain.create(registry).add({
						tag: i % 2 === 0 ? "A" : "B",
						payload: { n: i },
						backlinks: {},
						occurredAt: DateTime.add(base, { seconds: i }),
					})
				)
			)
		)
	)

type FeedLayer = Layer.Layer<Feed.EventFeed, unknown, EventStoreReader | Sequenced>

const ALL = new Set(["A", "B"])

/**
 * A memory store holding 20 events, the feed `feedLayer` builds over it, then 12 more events: the window the feed
 * keeps once it holds the head, a take from just after its start (older than a small window) and one from just
 * below the head.
 */
const observe = (feedLayer: FeedLayer) =>
	Effect.scoped(
		Effect.gen(function* () {
			yield* appendMany(1, 20)
			const feed = Context.get(yield* Layer.build(feedLayer), Feed.EventFeed)
			const start = yield* SubscriptionRef.get(feed.position)
			yield* appendMany(21, 12)
			const head = yield* feed.awaitAbove(start + 11)
			const window = yield* feed.window
			const older = yield* feed.take("older", start + 1, ALL, head, 100)
			const recent = yield* feed.take("recent", head - 2, ALL, head, 100)
			return {
				start,
				head,
				held: Arr.map(window.entries, (e) => e.seq),
				older: { source: older.source, first: Arr.map(older.items, (i) => sequenceOf(i))[0] },
				recent: { source: recent.source, items: Arr.map(recent.items, (i) => sequenceOf(i)) },
			}
		})
	).pipe(Effect.provide(Memory.layer(registry)))

const under = (layer: FeedLayer, config: unknown): FeedLayer =>
	layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))))

/** Sets an environment variable while `body` runs, and restores it after. */
const withEnv = <A, E, R>(name: string, value: string, body: Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const before = process.env[name]
			process.env[name] = value
			return before
		}),
		() => body,
		(before) =>
			Effect.sync(() => {
				if (before === undefined) delete process.env[name]
				else process.env[name] = before
			})
	)

describe("#199: the feed's options from Config", () => {
	it.live.fails(
		"#199: Feed.layerConfig reads the feed's options from Config under feed",
		() =>
			Effect.gen(function* () {
				// @ts-expect-error #199: not built yet
				const layerConfig: FeedLayer = Feed.layerConfig

				// { feed: { windowEvents: 7 } }: at most the last 7 events in the window, older positions from the store.
				const seven = yield* observe(under(layerConfig, { feed: { windowEvents: 7 } }))
				expect(seven.held.length).toBeLessThanOrEqual(7)
				expect(seven.held.length).toBeGreaterThan(0)
				expect(Arr.every(seven.held, (seq) => seq > seven.head - 7)).toBe(true)
				expect(seven.older).toEqual({ source: "database", first: seven.start + 2 })
				expect(seven.recent).toEqual({ source: "window", items: [seven.head - 1, seven.head] })

				// { feed: { windowEvents: 3, fillBatch: 2 } }: at most 3.
				const three = yield* observe(under(layerConfig, { feed: { windowEvents: 3, fillBatch: 2 } }))
				expect(three.held.length).toBeLessThanOrEqual(3)
				expect(three.held.length).toBeGreaterThan(0)
				expect(Arr.every(three.held, (seq) => seq > three.head - 3)).toBe(true)
				expect(three.older).toEqual({ source: "database", first: three.start + 2 })
				expect(three.recent).toEqual({ source: "window", items: [three.head - 1, three.head] })

				// An empty provider: Feed's defaults, as Feed.layer({}).
				const defaults = yield* observe(under(layerConfig, {}))
				expect(defaults).toEqual(yield* observe(Feed.layer({})))

				// The environment is not read: FEED_WINDOW_EVENTS=1 leaves the configured window at 7.
				const planted = yield* withEnv(
					"FEED_WINDOW_EVENTS",
					"1",
					observe(under(layerConfig, { feed: { windowEvents: 7 } }))
				)
				expect(planted.held.length).toBe(7)
			}),
		30_000
	)
})
