/**
 * `@causalog/testing/sync`: the laws over the real sync path (`@causalog/sync`, an optional peer of this
 * package; only this entry imports it).
 *
 * - `SyncLaws`: the evolution law across a device and a hub on different registry revisions (EV03), and the
 *   skewed-clock law (TM02).
 * - `SyncReplicas`: the `"sync"` transport of `Replicas`, each replica a device of one hub (V11).
 */
export * as SyncLaws from "./SyncLaws.js"
export * as SyncReplicas from "./SyncReplicas.js"
