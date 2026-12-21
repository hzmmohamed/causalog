<script setup lang="ts">
// One device of the live demo: a header with its state, the App/Events toggle and its online switch; its app (the
// default slot) or its event graph; a footer naming the hub and the other devices.
import { computed, nextTick, ref, watch } from "vue"
import type { LiveEvent } from "../../../../examples/company/src/live/Network.ts"
import DagGraph from "../demo/DagGraph.vue"
import { pending } from "../../../../examples/company/src/live/Inputs.ts"

const props = defineProps<{
	title: string
	/** `phone` or `console`: what the legend says holds an event the hub lacks. */
	kind: "phone" | "console"
	online: boolean
	view: "app" | "events"
	broken: boolean
	waiting: number
	events: ReadonlyArray<LiveEvent>
	ringed: ReadonlyArray<string>
	peers: ReadonlyArray<{ who: string; dot: "on" | "off" | "danger"; text: string }>
}>()
const emit = defineEmits<{ online: [online: boolean]; view: [view: "app" | "events"] }>()

const selected = ref<string>()
const pendingIds = computed(() => pending(props.events))

// The graph is wider than a phone's pane: bring the first ringed node into view when the Events view opens.
const scroller = ref<HTMLElement>()
const showRinged = async () => {
	await nextTick()
	const box = scroller.value
	const node = box?.querySelector<HTMLElement>(".ringed")
	if (box === undefined || node === null || node === undefined) return
	const room = box.getBoundingClientRect()
	const at = node.getBoundingClientRect()
	if (at.left < room.left || at.right > room.right) {
		box.scrollLeft += at.left - room.left - (room.width - at.width) / 2
	}
}
watch(
	() => [props.view, props.ringed.join()],
	() => props.view === "events" && props.ringed.length > 0 && void showRinged(),
	{ flush: "post" }
)
</script>

<template>
	<section class="pane" :class="{ offline: !online, broken }" :aria-label="title">
		<header class="pane-head">
			<span class="dot" :class="{ off: !online }" />{{ title }}<span class="sp" />
			<span class="seg" role="group" aria-label="Show">
				<button type="button" :class="{ on: view === 'app' }" :aria-pressed="view === 'app'" @click="emit('view', 'app')">App</button>
				<button type="button" :class="{ on: view === 'events' }" :aria-pressed="view === 'events'" @click="emit('view', 'events')">
					Events
				</button>
			</span>
			<button type="button" role="switch" class="switch" :class="{ on: online }" :aria-checked="online" @click="emit('online', !online)">
				<i />{{ online ? "Online" : "Offline" }}
			</button>
		</header>

		<div class="pbody">
			<slot v-if="view === 'app'" />
			<template v-else>
				<div class="legend">
					<span class="ev">at the hub</span><span class="ev pending">only on this {{ kind }}</span><span class="sp" />{{ events.length }} events · {{ waiting }} waiting
				</div>
				<div ref="scroller" class="graph-scroll">
					<div>
						<DagGraph
							:events="events"
							:appended="[]"
							:ringed="ringed"
							:pending="pendingIds"
							compact
							:selected="selected"
							@select="selected = $event"
						/>
					</div>
				</div>
			</template>
		</div>

		<footer class="pane-foot">
			<span v-for="peer in peers" :key="peer.who"><span class="dot" :class="peer.dot === 'on' ? undefined : peer.dot" /> {{ peer.text }}</span>
		</footer>
	</section>
</template>
