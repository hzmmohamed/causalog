/**
 * #218 (C08): a unit's events over WebSockets inside `workerd`, where the object is evicted while it holds the
 * sockets (Cloudflare's hibernatable WebSockets). The test starts the harness of `Workerd.test.ts`
 * (`./workerd/Harness.ts`) and asks its Worker for these routes, which the Worker (`./workerd/Worker.ts`) serves with
 * `Subscriptions.make` and `Subscriptions.connect`; until it has them, each test fails at the first of them.
 *
 * ```text
 * The object named <name>: a unit store (UnitStore.layer) of the library registry below, with Subscriptions.make
 * over it, its filter the events of the tag the upgrade request names in `tag` (every event without one). The
 * object's fetch, webSocketMessage and webSocketClose go to the bridge.
 *
 *   library: BookAdded, MemberJoined, FineCharged, each { n: number }, one fact per n
 *
 * WS   /live/<name>/listen?tag=<Tag>     a WebSocket to the Worker. The Worker connects to the object with
 *                                        Subscriptions.connect (its `fetch` the object's stub, from the beginning,
 *                                        `tag` passed on to the upgrade) and sends each event it delivers, in order,
 *                                        as one text { tag, n }
 * POST /live/<name>/append { tag, n }    -> 200 { stored: true }: one event, one commit
 * GET  /live/<name>/instance             -> { instance }: drawn once per instance of the object's class
 * GET  /live/<name>/upgrades             -> { upgrades }: the socket upgrades the object accepted, counted in its
 *                                           storage, so the count survives an eviction
 * ```
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"

import { start } from "./workerd/Harness.js"

import type { Workerd } from "./workerd/Harness.js"

type Tag = "BookAdded" | "MemberJoined" | "FineCharged"

/** `workerd` on the harness's Worker, its storage in a directory of its own, for the length of `body`. */
const withWorkerd = async <A>(body: (workerd: Workerd) => Promise<A>): Promise<A> => {
	const dir = mkdtempSync(join(tmpdir(), "causalog-live-"))
	const workerd = await start({ dir })
	try {
		return await body(workerd)
	} finally {
		await workerd.stop()
		rmSync(dir, { recursive: true, force: true })
	}
}

/** A request to the Worker; its status and JSON body, failing on any status but 200. */
const call = async (workerd: Workerd, method: "GET" | "POST", path: string, body?: unknown) => {
	const response = await fetch(
		`${workerd.url}${path}`,
		method === "GET" ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }
	)
	const text = await response.text()
	if (response.status !== 200) throw new Error(`${method} ${path} answered ${response.status}: ${text}`)
	return JSON.parse(text) as Record<string, unknown>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const live = (name: string) => ({
	instance: async (workerd: Workerd) => (await call(workerd, "GET", `/live/${name}/instance`)).instance as string,
	upgrades: async (workerd: Workerd) => (await call(workerd, "GET", `/live/${name}/upgrades`)).upgrades as number,
	append: async (workerd: Workerd, tag: Tag, n: number) =>
		expect(await call(workerd, "POST", `/live/${name}/append`, { tag, n })).toEqual({ stored: true }),
})

/** A client of the Worker's: what it has heard, in order, and its socket. */
const listen = async (workerd: Workerd, name: string, tag?: Tag) => {
	const socket = new WebSocket(`${workerd.url.replace(/^http/, "ws")}/live/${name}/listen${tag === undefined ? "" : `?tag=${tag}`}`)
	const heard: Array<{ readonly tag: string; readonly n: number }> = []
	socket.addEventListener("message", (event) => heard.push(JSON.parse(String(event.data)) as { tag: string; n: number }))
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve())
		socket.addEventListener("error", () => reject(new Error(`the Worker refused /live/${name}/listen`)))
	})
	return { heard, socket }
}

/** Waits until `condition` holds; fails naming `what` after `ms`. */
const eventually = async (what: string, condition: () => boolean, ms = 10_000) => {
	const until = Date.now() + ms
	while (!condition()) {
		if (Date.now() > until) throw new Error(`not within ${ms} ms: ${what}`)
		await sleep(20)
	}
}

/** Leaves the object idle until workerd evicts it (its instance changes); at most 30 seconds. */
const evicted = async (workerd: Workerd, name: string) => {
	const instance = await live(name).instance(workerd)
	// Each look wakes the object, so each waits a whole idle spell first.
	let now = instance
	for (const wait of [12_000, 12_000, 6_000]) {
		await sleep(wait)
		now = await live(name).instance(workerd)
		if (now !== instance) break
	}
	expect(now, `${name} was evicted within 30 seconds`).not.toBe(instance)
}

describe("#218: the unit's events over WebSockets, in workerd", () => {
	it.fails(
		"#218: a client hears both events when the object is evicted between them, once each and in order",
		async () => {
			await withWorkerd(async (workerd) => {
				// First set: a client from the beginning hears A, the object is evicted with the socket open, then B.
				const unit = live("evicted")
				const client = await listen(workerd, "evicted")
				await unit.append(workerd, "BookAdded", 1)
				await eventually("A arrives", () => client.heard.length === 1)
				await evicted(workerd, "evicted")
				expect(client.socket.readyState).toBe(WebSocket.OPEN)
				await unit.append(workerd, "MemberJoined", 2)
				await eventually("B arrives", () => client.heard.length >= 2)
				await sleep(200)
				expect(client.heard).toEqual([
					{ tag: "BookAdded", n: 1 },
					{ tag: "MemberJoined", n: 2 },
				])
				expect(await unit.upgrades(workerd), "the client never reconnected").toBe(1)
				client.socket.close()

				// Second set: 3 clients with different filters, over 2 evictions, 30 events each.
				const desks = live("desks")
				const tags: ReadonlyArray<Tag> = ["BookAdded", "MemberJoined", "FineCharged"]
				const clients = await Promise.all(tags.map((tag) => listen(workerd, "desks", tag)))
				let n = 0
				for (let round = 0; round < 3; round++) {
					if (round > 0) await evicted(workerd, "desks")
					for (let i = 0; i < 10; i++) for (const tag of tags) await desks.append(workerd, tag, ++n)
				}
				await eventually("every client has its 30", () => clients.every((c) => c.heard.length >= 30), 20_000)
				await sleep(200)
				for (const [i, tag] of tags.entries()) {
					const expected = Array.from({ length: 30 }, (_, k) => ({ tag, n: 3 * k + i + 1 }))
					expect(clients[i]!.heard, tag).toEqual(expected)
					expect(clients[i]!.socket.readyState, tag).toBe(WebSocket.OPEN)
				}
				expect(await desks.upgrades(workerd), "no client reconnected").toBe(3)
				for (const c of clients) c.socket.close()
			})
		},
		120_000
	)
})
