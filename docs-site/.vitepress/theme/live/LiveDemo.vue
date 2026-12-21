<script setup lang="ts">
// The live demo: a dispatcher console and two couriers' phones, each with a store of its own, syncing through a hub
// in this tab. Every command runs on the device it is sent from; its events reach the others only through sync.
// The runtime is imported when the page mounts, never during the docs' server render.
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from "vue"
import type { DeviceId, NetworkState } from "../../../../examples/company/src/live/Network.ts"
import type { CommandName, Session, startSession } from "../../../../examples/company/src/live/Session.ts"
import CourierApp from "./CourierApp.vue"
import DevicePane from "./DevicePane.vue"
import DispatcherApp from "./DispatcherApp.vue"
import * as pick from "../../../../examples/company/src/live/Inputs.ts"
import "../demo/demo.css"
import "./live.css"

type Views = typeof import("../../../../examples/company/src/live/Views.ts")
type Courier = "amira" | "omar"

const views = shallowRef<Views>()
const state = shallowRef<NetworkState>()
const failed = ref<string>()
const busy = ref(true)
const unsafe = ref(false)
/**
 * The shared timeline (decision 3C) is a band under the panes behind a toolbar switch, off by default. It is built
 * separately; until then the switch is not shown.
 */
const timelineBuilt = false
const timeline = ref(false)
const view = reactive<Record<DeviceId, "app" | "events">>({ dispatcher: "app", amira: "app", omar: "app" })
/** What the device's last command came back with, when it did not run. */
const notes = reactive<Partial<Record<DeviceId, string>>>({})

let start: typeof startSession | undefined
const session = shallowRef<Session>()
/** Bumped by each rebuild: a session that finishes starting after a newer one was asked for is closed at once. */
let generation = 0

/** Closes a session the page has let go of. Its failure changes nothing on screen: the page has moved on. */
const discard = (old: Session | undefined) => old?.close().catch(() => undefined)

const build = async (nextUnsafe: boolean) => {
	const mine = ++generation
	busy.value = true
	failed.value = undefined
	const old = session.value
	session.value = undefined
	await discard(old)
	state.value = undefined
	unsafe.value = nextUnsafe
	for (const id of devices) {
		view[id] = "app"
		delete notes[id]
	}
	try {
		const next = await start!((s) => mine === generation && (state.value = s), { unsafe: nextUnsafe, tickMs: 1000 })
		if (mine !== generation) return void (await discard(next))
		session.value = next
	} catch (error) {
		if (mine === generation) failed.value = String(error)
	} finally {
		if (mine === generation) busy.value = false
	}
}

const devices: ReadonlyArray<DeviceId> = ["dispatcher", "amira", "omar"]
const titles: Record<DeviceId, string> = { dispatcher: "Dispatcher console", amira: "Amira's phone", omar: "Omar's phone" }
const courierNames: Record<Courier, string> = { amira: "Amira Hassan", omar: "Omar Nabil" }
const places = ["Heliopolis hub", "Nasr City", "Abbas El Akkad", "Maadi depot gate", "Zamalek", "Dokki"]
const newCouriers = ["Nour Adel", "Karim Saad", "Laila Mostafa", "Youssef Fathy"]
const commandText: Partial<Record<CommandName, string>> = { AssignPackage: "Assigning a package", OpenCase: "Opening a case" }

const events = (device: DeviceId) => state.value?.devices[device].events ?? []

const act = async (device: DeviceId, name: CommandName, input: unknown) => {
	const current = session.value
	if (current === undefined || input === undefined) return
	busy.value = true
	delete notes[device]
	// A rebuild while the command runs replaces the session: what the old one answers is no longer shown.
	const stillCurrent = () => session.value === current
	try {
		const result = await current.run(device, name, input)
		if (!stillCurrent()) return
		if (result._tag === "NeedsHub") notes[device] = `${commandText[name] ?? name} needs the hub.`
		if (result._tag === "Refused") notes[device] = `Refused: ${result.message}`
	} catch (error) {
		if (stillCurrent()) notes[device] = `${name} did not run: ${String(error)}`
	} finally {
		if (stillCurrent()) busy.value = false
	}
}

const setOnline = async (device: DeviceId, online: boolean) => {
	const current = session.value
	if (current === undefined) return
	try {
		await current.setOnline(device, online)
		if (online && session.value === current) await current.sync(device)
	} catch (error) {
		if (session.value === current) notes[device] = `The link did not change: ${String(error)}`
	}
}

const dispatcher = {
	register: () => act("dispatcher", "PackageRegistered", { ref: pick.nextRef(events("dispatcher")) }),
	onboard: () => {
		const known = new Set(pick.couriers(events("dispatcher")).map((c) => c.name))
		const name = newCouriers.find((n) => !known.has(n)) ?? `Courier ${known.size + 1}`
		return act("dispatcher", "CourierOnboarded", { depot: pick.depotOf(events("dispatcher")), name })
	},
	assign: (ref: string, courier: string) =>
		act("dispatcher", "AssignPackage", { package: pick.packageOf(events("dispatcher"), ref)?.id, courier }),
	open: (ref: string, reason: string) =>
		act("dispatcher", "OpenCase", { about: pick.lastScanOf(events("dispatcher"), ref)?.id, reason }),
	resolve: (caseId: string, outcome: string) => act("dispatcher", "ResolveCase", { case: caseId, outcome }),
}

const scan = (device: Courier, ref: string) => {
	// Each package has its place on the route: PKG-0041 at Heliopolis hub, PKG-0042 at Nasr City, and on.
	const place = places[(Number(ref.split("-").at(-1)) - 41 + places.length) % places.length]!
	return act(device, "ScanPackage", pick.scanInput(events(device), ref, courierNames[device], place))
}
const flag = (device: Courier, ref: string) => {
	const about = pick.lastScanOf(events(device), ref)?.id
	return act(device, "OpenCase", about === undefined ? undefined : { about, reason: "DAMAGED" })
}

const ringed = computed(() => state.value?.breaks.flatMap((b) => b.events.map((e) => e.id)) ?? [])
const brokenOn = computed(() => new Set(state.value?.breaks.flatMap((b) => b.events.map((e) => e.origin)) ?? []))
const bannerParts = computed(() => {
	const b = state.value && views.value?.banner(state.value)
	if (b === undefined) return undefined
	const colon = b.text.indexOf(": ")
	return { rule: b.text.slice(0, colon), rest: b.text.slice(colon + 2) }
})
const showBothCases = () => brokenOn.value.forEach((id) => id !== "hub" && (view[id] = "events"))
/** From the model's `offline: false`; before a session exists, nothing is greyed. */
const needsHub = (name: CommandName) => session.value?.needsHub(name) ?? false

onMounted(async () => {
	try {
		const [sessions, viewModule] = await Promise.all([
			import("../../../../examples/company/src/live/Session.ts"),
			import("../../../../examples/company/src/live/Views.ts"),
		])
		start = sessions.startSession
		views.value = viewModule
	} catch (error) {
		failed.value = String(error)
		return
	}
	await build(false)
})
onBeforeUnmount(() => {
	generation++
	void discard(session.value)
})
</script>

<template>
	<div class="ges-demo live">
		<div class="tb">
			<div>
				<h1>Live demo · Cairo East depot</h1>
				<p>Three devices and a hub, all running in this tab. Take a device offline and keep working.</p>
			</div>
			<span class="sp" />
			<span v-if="state" class="chip"><span class="dot" />Hub · position {{ state.hub.position }}</span>
			<button type="button" role="switch" class="switch danger" :class="{ on: unsafe }" :aria-checked="unsafe" :disabled="busy && !state" @click="build(!unsafe)">
				<i />Unsafe model
			</button>
			<button v-if="timelineBuilt" type="button" role="switch" class="switch" :class="{ on: timeline }" :aria-checked="timeline" @click="timeline = !timeline">
				<i />Timeline
			</button>
			<button type="button" class="btn sm" @click="build(unsafe)">Reset</button>
		</div>

		<p v-if="failed" class="block danger loading">The demo could not start: {{ failed }}</p>
		<p v-else-if="!state || !views" class="loading muted">Starting three devices and a hub…</p>

		<template v-else>
			<div v-if="bannerParts" class="block danger banner" role="alert">
				<div class="sp">
					<p class="block-title">A rule broke when the devices synced</p>
					<p>
						<b>{{ bannerParts.rule }}:</b> {{ bannerParts.rest }} The unsafe model lets that command run offline; the real model only
						runs it online.
					</p>
				</div>
				<button type="button" class="btn sm" @click="showBothCases">Show both cases</button>
				<button type="button" class="btn sm" @click="build(unsafe)">Reset</button>
			</div>

			<div class="panes">
				<DevicePane
					v-for="id in devices"
					:key="id"
					:title="titles[id]"
					:kind="id === 'dispatcher' ? 'console' : 'phone'"
					:online="state.devices[id].online"
					:view="view[id]"
					:broken="brokenOn.has(id)"
					:waiting="state.devices[id].waiting"
					:events="state.devices[id].events"
					:ringed="ringed"
					:peers="views.peers(state, id)"
					@online="setOnline(id, $event)"
					@view="view[id] = $event"
				>
					<p v-if="notes[id]" class="block danger">{{ notes[id] }}</p>
					<DispatcherApp
						v-if="id === 'dispatcher'"
						:rows="views.packageRows(state, id)"
						:cases="views.caseRows(state, id)"
						:couriers="pick.couriers(state.devices[id].events)"
						:online="state.devices[id].online"
						:waiting="pick.waitingText(state.devices[id].events)"
						:assign-needs-hub="needsHub('AssignPackage')"
						:case-needs-hub="needsHub('OpenCase')"
						:busy="busy"
						@register="dispatcher.register"
						@onboard="dispatcher.onboard"
						@assign="dispatcher.assign"
						@open="dispatcher.open"
						@resolve="dispatcher.resolve"
					/>
					<CourierApp
						v-else
						:rows="views.courierRows(state, id)"
						:flagged="Object.fromEntries(views.courierRows(state, id).map((r) => [r.ref, pick.flaggedAt(state!.devices[id].events, id, r.ref)]))"
						:shift-start="pick.shiftStart(state.devices[id].events, courierNames[id])"
						:online="state.devices[id].online"
						:waiting="pick.waitingText(state.devices[id].events)"
						:flag-needs-hub="needsHub('OpenCase')"
						:busy="busy"
						@scan="scan(id, $event)"
						@flag="flag(id, $event)"
					/>
				</DevicePane>
			</div>
		</template>
	</div>
</template>
