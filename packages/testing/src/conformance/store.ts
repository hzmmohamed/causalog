import { it } from "./vitest.js"

import type { Layer } from "effect"
import type { EventStore } from "causalog"
import type { EventStoreReader, EventStoreWriter, RetentionOptions } from "causalog/store"
import type { Registry } from "causalog"
import type { Capabilities, Capability } from "./capabilities.js"

/**
 * A fresh store per call: every case provides its own, so no case sees another's
 * events. The error channel is `unknown` so a SQLite layer can fail with
 * `ConfigError`.
 *
 * @since 0.1.0
 * @experimental
 */
export type ConformanceLayerFactory = (
	registry: Registry.Any,
	options?: RetentionOptions
) => Layer.Layer<EventStore | EventStoreReader | Capability, unknown>

/**
 * The reader and writer views an application wires: for memory and SQLite,
 * the store layer's own (one instance); for Postgres, its standalone reader and
 * writer layers over one database, each its own instance. A fresh store per call.
 *
 * @since 0.1.0
 * @experimental
 */
export type ConformanceViewsFactory = (
	registry: Registry.Any
) => Layer.Layer<EventStoreReader | EventStoreWriter, unknown>

/**
 * Opens one backing under several registries, as an app that updates reopens
 * its data: each call gives a fresh, empty backing, and every layer the
 * returned function builds opens that same backing under its registry.
 */
export type ConformanceReopenFactory = () => (
	registry: Registry.Any
) => Layer.Layer<EventStore | EventStoreReader | Capability, unknown>

/**
 * One store under the conformance suite.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ConformanceStore {
	readonly name: string
	readonly layer: ConformanceLayerFactory
	readonly capabilities: Capabilities
	/** Separately built reader and writer views, when the store has them. */
	readonly views?: ConformanceViewsFactory
	/**
	 * `false` for a store built without its live machinery (a short-lived host: `Postgres.layerServerless`,
	 * as a Cloudflare Worker builds it), whose `subscribe` is unavailable by
	 * configuration: the subscribe and delivery contracts and every other case that subscribes are skipped,
	 * visibly. Defaults to `true`.
	 */
	readonly live?: boolean
	/**
	 * The store's backing reopened under another registry, when it outlives a
	 * layer (not the memory store): the cases that read the same data after
	 * the registry learns a tag run only with it.
	 */
	readonly reopen?: ConformanceReopenFactory
}

/** Whether the store under test subscribes ({@link ConformanceStore.live}). */
export const subscribes = (store: ConformanceStore): boolean => store.live !== false

/** The title suffix of a case skipped because the store does not subscribe. */
export const notLive = "(skipped: built with live: false)"

/** `it.effect` for a case that subscribes: skipped on a store that does not ({@link ConformanceStore.live}). */
export const itSubscribing = (store: ConformanceStore) => (subscribes(store) ? it.effect : it.effect.skip)

/** `it.live` for a case that subscribes: skipped on a store that does not. */
export const itLiveSubscribing = (store: ConformanceStore) => (subscribes(store) ? it.live : it.live.skip)
