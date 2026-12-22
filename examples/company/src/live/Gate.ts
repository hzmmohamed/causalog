/**
 * The offline switch of a device in the live demo: its port to the hub, held shut while the device is "offline".
 */
import { Effect } from "effect"
import { HubUnreachable } from "causalog/sync-ports"

import type { HubService } from "causalog/sync-ports"

/**
 * `port` as a device with a switch sees it: while `isOnline()` is false every call fails as `HubUnreachable`
 * ("offline"), the same failure a device reads from a hub that gave no answer; otherwise the call goes through.
 * The switch is read at each call, so a push cut mid-way stops at the next call it makes.
 */
export const gated = (port: HubService, isOnline: () => boolean): HubService => {
	const through =
		<Args extends ReadonlyArray<unknown>, A, E>(call: (...args: Args) => Effect.Effect<A, E>): ((...args: Args) => Effect.Effect<A, E | HubUnreachable>) =>
		(...args: Args) =>
			Effect.suspend((): Effect.Effect<A, E | HubUnreachable> => (isOnline() ? call(...args) : Effect.fail(new HubUnreachable({ message: "offline" }))))
	return {
		handshake: through(port.handshake),
		submit: through(port.submit),
		fetchEvent: through(port.fetchEvent),
		fetchByFilter: through(port.fetchByFilter),
		fetchAliases: through(port.fetchAliases),
	}
}
