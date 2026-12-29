/**
 * The conformance suite: every contract case, run on one store from one
 * place. A store test file calls `Conformance.suite` once with its layer, its
 * capabilities and the gaps it has today; every store runs the same case
 * list, and what a store lacks shows as skipped cases, or as failing cases
 * its known gaps name by title.
 */
import { collect, describe, expect, it } from "./vitest.js"
import { Context, Effect, Layer, Option, Schema as S } from "effect"

import { EventStore, Registry } from "causalog"
import { Prunable, Sequenced } from "causalog/store"
import { SyncInbox, SyncQueue, SyncStatus } from "../internal/coreSource.js"
import type { EventStoreReader, RetentionOptions } from "causalog/store"
import { describeAdvisoryReadContract } from "./advisoryReadContract.js"
import { describeAppendContract } from "./appendContract.js"
import { describeBacklinkTagContract } from "./backlinkTagContract.js"
import { describeCanonicalFormContract } from "./canonicalFormContract.js"
import { describeCommandContract } from "./commandContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeDeliveryContract } from "./deliveryContract.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
import { describeExportContract } from "./exportContract.js"
import { describeFluentFilterContract } from "./fluentFilterContract.js"
import { describeIdsReadContract } from "./idsReadContract.js"
import { describeLocalOnlyContract } from "./localOnlyContract.js"
import { describeMultiFilterContract } from "./multiFilterContract.js"
import { describePendingChainsContract } from "./pendingChainsContract.js"
import { describePositionContract } from "./positionContract.js"
import { describeQueryContract } from "./queryContract.js"
import { describeReducerContract } from "./reducerContract.js"
import { describeFoldCacheContract } from "./foldCacheContract.js"
import { describeQueryWindowContract } from "./queryWindowContract.js"
import { describeReadContract } from "./readContract.js"
import { describeReplicationContract } from "./replicationContract.js"
import { describeSubscribeContract } from "./subscribeContract.js"
import { describeUnionPathAgreementContract } from "./unionPathAgreementContract.js"
import { describeUnknownTagContract } from "./unknownTagContract.js"
import { describeRequiredBacklinkContract } from "./requiredBacklinkContract.js"

import type { CapabilitiesOf, Capability } from "./capabilities.js"
import { notLive, subscribes } from "./store.js"
import type {
	ConformanceLayerFactory,
	ConformanceReopenFactory,
	ConformanceStore,
	ConformanceViewsFactory,
} from "./store.js"

export type {
	ConformanceLayerFactory,
	ConformanceReopenFactory,
	ConformanceStore,
	ConformanceViewsFactory,
} from "./store.js"
export { describeUnionPathAgreementContract } from "./unionPathAgreementContract.js"

const capabilityRegistry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

/**
 * The capabilities a store declares are the ones its layer provides (the type
 * fixes them, see `CapabilitiesOf`; this checks the built layer agrees), and
 * the members no store implements are gone from the core.
 */
const describeCapabilities = (subject: ConformanceStore) =>
	describe(`${subject.name}: capabilities`, () => {
		it.effect("the layer provides exactly the declared capabilities", () =>
			Effect.gen(function* () {
				const context = yield* Layer.build(subject.layer(capabilityRegistry))
				expect({
					sequenced: Option.isSome(Context.getOption(context, Sequenced)),
					prunable: Option.isSome(Context.getOption(context, Prunable)),
					syncQueue: Option.isSome(Context.getOption(context, SyncQueue)),
					syncInbox: Option.isSome(Context.getOption(context, SyncInbox)),
					syncStatus: Option.isSome(Context.getOption(context, SyncStatus)),
				}).toEqual({
					sequenced: subject.capabilities.sequenced,
					prunable: subject.capabilities.prunable,
					syncQueue: subject.capabilities.syncQueue,
					syncInbox: subject.capabilities.syncInbox,
					syncStatus: subject.capabilities.syncStatus,
				})
			}).pipe(Effect.scoped)
		)

		it.effect("the core carries no capability or sync member and no member that dies", () =>
			Effect.gen(function* () {
				const store: object = yield* EventStore
				const absent = [
					"head",
					"deleteEvents",
					"replicateFromRemote",
					"insertReplicatedEvent",
					"insertReplicatedEvents",
					"getPendingLocalEvents",
					"getPendingChains",
					"markEventsSynced",
					"recordSyncOutcome",
					"recordSyncFailure",
					"getParkedEvents",
					"unparkEvents",
					"localStats",
					"scopeProgress",
					"syncProgress",
				].filter((member) => member in store)
				expect(absent).toEqual([])
			}).pipe(Effect.provide(subject.layer(capabilityRegistry)))
		)
	})

/** The store a layer opens: its core, its reader, and the capabilities `Caps` it provides. */
type StoreLayer<Caps> = Layer.Layer<EventStore | EventStoreReader | Caps, unknown>

/**
 * What `Conformance.suite` runs every contract case on: one store, and the gaps it has today.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options<Caps extends Capability> {
	/** The store's name, the first words of every suite's title. */
	readonly name: string
	/** A fresh, empty store of `registry` each call (see `ConformanceLayerFactory`). */
	readonly layer: (registry: Registry.Any, options?: RetentionOptions) => StoreLayer<Caps>
	/**
	 * The capabilities the layer provides, fixed by its type (`Conformance.everyCapability`,
	 * `Conformance.noCapability`, or flags typed `Conformance.CapabilitiesOf<Caps>`); a case needing one the store
	 * lacks is skipped.
	 */
	readonly capabilities: CapabilitiesOf<Caps>
	/**
	 * The cases this store fails today, each by its full title, with why (`because`, free text: a bug id, an issue,
	 * a sentence). Each runs as failing (`it.fails`), so the marker is real: fixing the store turns the case red
	 * until its gap comes off the list. A gap naming no case is an error once the suite is registered. Default:
	 * none.
	 */
	readonly knownGaps?: ReadonlyArray<{ readonly case: string; readonly because: string }>
	/** The reader and writer views an application wires (see `ConformanceViewsFactory`); without it their case is skipped. */
	readonly views?: ConformanceViewsFactory
	/**
	 * `false` for a store built without its live machinery (`Postgres.layerServerless`): the cases that subscribe
	 * are skipped, visibly. Default `true`.
	 */
	readonly live?: boolean
	/** The store's backing opened under several registries (see `ConformanceReopenFactory`). */
	readonly reopen?: () => (registry: Registry.Any) => StoreLayer<Caps>
}

/**
 * Registers every contract case on one store, under vitest with `@effect/vitest`.
 *
 * A case `knownGaps` names by title is registered as failing; a gap naming no case throws, naming it.
 *
 * **Example** (Running the suite on a store)
 *
 * ```ts
 * import { Memory } from "causalog/memory"
 * import { Conformance } from "@causalog/testing/store"
 *
 * Conformance.suite({
 *   name: "my store",
 *   layer: (registry) => Memory.layer(registry),
 *   capabilities: Conformance.everyCapability,
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const suite = <Caps extends Capability>(options: Options<Caps>): void => {
	const { name } = options
	const subject: ConformanceStore = {
		name,
		// A case that needs a capability `Caps` leaves out is skipped by
		// `capabilities`, which the type ties to `Caps`.
		layer: options.layer as ConformanceLayerFactory,
		capabilities: options.capabilities,
		...(options.views === undefined ? {} : { views: options.views }),
		...(options.live === undefined ? {} : { live: options.live }),
		// Typed by `Caps` as `layer` is, for the same reason.
		...(options.reopen === undefined ? {} : { reopen: options.reopen as ConformanceReopenFactory }),
	}
	const gaps = new Map((options.knownGaps ?? []).map((gap) => [gap.case, gap.because] as const))
	const live = subscribes(subject)
	/** Once every case is registered: each gap names a case, and one this store runs. */
	const checkGaps = (registered: ReadonlyMap<string, boolean>) => {
		const quoted = (titles: ReadonlyArray<string>) => titles.map((title) => JSON.stringify(title)).join(", ")
		const unknown = [...gaps.keys()].filter((title) => !registered.has(title))
		if (unknown.length > 0)
			throw new Error(
				`Conformance.suite("${name}"): knownGaps names no case: ${quoted(unknown)} (a gap names a case by its full title)`
			)
		const skipped = [...gaps.keys()].filter((title) => registered.get(title) === false)
		if (skipped.length > 0)
			throw new Error(
				`Conformance.suite("${name}"): knownGaps names a case this store skips: ${quoted(skipped)} (it needs a capability, views, reopen or a live store this one lacks; a skipped case takes no gap)`
			)
	}
	collect(gaps, checkGaps, () =>
		describe(`${name}: conformance`, () => {
			describeCapabilities(subject)
			describeQueryWindowContract(subject)
			if (live) describeSubscribeContract(subject)
			else describe.skip(`${name}: subscribe ${notLive}`, () => {})
			describeAdvisoryReadContract(subject)
			describeCommandContract(subject)
			describePositionContract(subject)
			describeIdsReadContract(subject)
			describeEncodedReadContract(subject)
			describeLocalOnlyContract(subject)
			describeDeleteContract(subject)
			describeUnionPathAgreementContract(subject)
			describeBacklinkTagContract(subject)
			describeAppendContract(subject)
			describeMultiFilterContract(subject)
			describeFluentFilterContract(subject)
			describeReadContract(subject)
			if (live) describeDeliveryContract(subject)
			else describe.skip(`${name}: delivery ${notLive}`, () => {})
			describeQueryContract(subject)
			describeFoldCacheContract(subject)
			describeReducerContract(subject)
			describeReplicationContract(subject)
			describeUnknownTagContract(subject)
			describeRequiredBacklinkContract(subject)
			describeCanonicalFormContract(subject)
			describePendingChainsContract(subject)
			describeExportContract(subject)
		})
	)
}
