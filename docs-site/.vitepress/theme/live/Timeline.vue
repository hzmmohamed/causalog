<script setup lang="ts">
// The shared timeline (decision 3C): one lane per device and the hub, one column per event with the lanes that hold a
// copy. A copy still waiting on its device to send it is dashed. The band scrolls sideways inside its frame.
import { computed } from "vue"
import type { DeviceId } from "../../../../examples/company/src/live/Network.ts"

type Lane = DeviceId | "hub"
type Column = { id: string; label: string; time: string; lanes: ReadonlyArray<Lane>; pendingOn?: DeviceId }

const props = defineProps<{ columns: ReadonlyArray<Column> }>()

const lanes: ReadonlyArray<readonly [Lane, string]> = [
	["dispatcher", "Dispatcher"],
	["hub", "Hub"],
	["amira", "Amira's phone"],
	["omar", "Omar's phone"],
]
const laneHeight = 46
const gutter = 170
const pitch = 160

/** `PackageScanned 0044 · 09:05` → the tag, then the rest. */
const split = (label: string) => {
	const at = label.indexOf(" ")
	return at < 0 ? ([label, ""] as const) : ([label.slice(0, at), label.slice(at + 1)] as const)
}
const width = computed(() => gutter + props.columns.length * pitch)
</script>

<template>
	<div class="tl" role="group" aria-label="Shared timeline">
		<div class="tl-scroll">
			<div class="tl-body" :style="{ width: `${Math.max(width, 0)}px`, height: `${lanes.length * laneHeight}px` }">
				<div v-for="([lane, name], row) in lanes" :key="lane" class="lane" :style="{ top: `${row * laneHeight}px` }">
					<b>{{ name }}</b>
				</div>
				<template v-for="(column, col) in columns" :key="column.id">
					<div
						v-for="lane in column.lanes"
						:key="lane"
						class="ev"
						:class="{ pending: column.pendingOn === lane, cases: !column.label.startsWith('Package') }"
						:style="{ left: `${gutter + col * pitch}px`, top: `${lanes.findIndex(([l]) => l === lane) * laneHeight + 7}px` }"
						:title="column.label"
					>
						<b>{{ split(column.label)[0] }}</b>
						<span class="id">{{ split(column.label)[1] }}</span>
					</div>
				</template>
			</div>
		</div>
		<div class="legend">
			Each device's events in time · dashed: only on that device · a column: one event and its copies
		</div>
	</div>
</template>
