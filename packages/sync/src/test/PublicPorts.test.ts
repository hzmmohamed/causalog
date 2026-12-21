/**
 * #368 (SY-1): the sync ports, their errors and the types their signatures name come from a public entry,
 * `causalog/sync-ports`, which `@causalog/sync`'s root re-exports; `causalog/internal` no longer has them.
 *
 * The entry is loaded as `import(/* @vite-ignore *\/ specifier)` (batch 2's N5): vite resolves a literal import when
 * it transforms the file, so an entry that does not exist yet would fail the whole file, not the one test.
 */
import { describe, expect, it } from "@effect/vitest"

/** The fourteen values: the ports, and the errors a device catches. */
const VALUES = [
	"Hub",
	"SyncQueue",
	"SyncInbox",
	"SyncStatus",
	"SyncWatermark",
	"DeviceLedger",
	"QuarantineStore",
	"SyncAuthDenied",
	"ProtocolTooOld",
	"ProtocolTooNew",
	"HubUnreachable",
	"AuthoringClassRefused",
	"AuthorMismatch",
	"ChainTooLargeError",
] as const

type ValueName = (typeof VALUES)[number]

const valueOf = (module: object, name: string): unknown => (module as Record<string, unknown>)[name]

describe("#368: the sync ports' entry", () => {
	it.fails("#368: the sync ports, their errors and their signature types come from causalog/sync-ports", async () => {
		const root = (await import(/* @vite-ignore */ "../index.js")) as typeof import("../index.js")
		// @ts-expect-error #368: not built yet
		const typedRoot: Pick<typeof import("causalog/sync-ports"), ValueName> = root
		expect.soft(VALUES.filter((name) => valueOf(typedRoot, name) === undefined), "missing from @causalog/sync").toEqual([])

		const specifier = "causalog/sync-ports"
		// @ts-expect-error #368: not built yet
		const entry = (await import(/* @vite-ignore */ specifier)) as typeof import("causalog/sync-ports")
		expect(VALUES.filter((name) => valueOf(entry, name) === undefined), "missing from causalog/sync-ports").toEqual([])
		for (const name of VALUES) expect(valueOf(root, name), name).toBe(valueOf(entry, name))

		// The types a port's signature names, from the entry: they type-check once the marker goes.
		// @ts-expect-error #368: not built yet
		type Signatures = [import("causalog/sync-ports").HandshakeRequest, import("causalog/sync-ports").EventChain, import("causalog/sync-ports").StreamSeed, import("causalog/sync-ports").HubService, import("causalog/sync-ports").QuarantinedEvent, import("causalog/sync-ports").LocalTagStats]
		const signatures: ReadonlyArray<Signatures> = []
		expect(signatures).toEqual([])
	})

	it.fails("#368: causalog/internal no longer exports the sync ports", async () => {
		const internal = Object.keys(await import("causalog/internal"))
		expect({
			ports: VALUES.filter((name) => internal.includes(name)),
			// A store-kit name that stays, so the check is not "the entry is empty".
			planAppend: internal.includes("planAppend"),
		}).toEqual({ ports: [], planAppend: true })
	})
})
