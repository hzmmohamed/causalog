<script setup lang="ts">
// The dispatcher console: every package with its courier, last scan and open cases, and the open cases. A command
// decided online only is greyed while the console is offline, with the reason on hover and in the offline note.
import { ref } from "vue"

defineProps<{
	rows: ReadonlyArray<{ ref: string; courier?: string; lastScan?: string; openCases: number; broken: boolean; canAssign: boolean }>
	cases: ReadonlyArray<{ id: string; about: string; scan: string; reason: string; openedBy: string; at: string; broken: boolean }>
	couriers: ReadonlyArray<{ id: string; name: string }>
	online: boolean
	/** `2 events waiting`, for the offline note. */
	waiting: string
	assignNeedsHub: boolean
	caseNeedsHub: boolean
	busy: boolean
}>()
const emit = defineEmits<{
	register: []
	onboard: []
	assign: [ref: string, courier: string]
	open: [ref: string, reason: string]
	resolve: [caseId: string, outcome: string]
}>()

/** The row whose inline picker is open: `assign:PKG-0045`, `open:PKG-0042`, `resolve:<case id>`. */
const picking = ref<string>()
const pick = (key: string) => (picking.value = picking.value === key ? undefined : key)
const chose = (event: Event, then: (value: string) => void) => {
	const value = (event.target as HTMLSelectElement).value
	picking.value = undefined
	if (value !== "") then(value)
}

/** A picker takes the focus as it opens, so leaving it (blur) closes it. */
const vFocus = { mounted: (el: HTMLElement) => el.focus() }

const reasons = [
	{ value: "LATE", text: "Late" },
	{ value: "DAMAGED", text: "Damaged box" },
	{ value: "LOST", text: "Lost" },
]
const outcomes = ["Delivered", "Returned to depot", "Lost"]
const assignHint = "Assigning a package needs the hub"
const caseHint = "Opening a case needs the hub"
</script>

<template>
	<div v-if="!online" class="block warning">
		<p class="block-title">Offline · {{ waiting }}</p>
		Packages registered here are kept on this console and sent when it reconnects.<template v-if="assignNeedsHub">{{
			" " + assignHint
		}}.</template><template v-if="caseNeedsHub">{{ " " + caseHint }}.</template>
	</div>

	<div class="ph">
		Packages<span class="sp" />
		<button type="button" class="btn sm" :disabled="busy" @click="emit('register')">Register package</button>
		<button type="button" class="btn sm" :disabled="busy" @click="emit('onboard')">Onboard courier</button>
	</div>
	<div class="scroll">
		<table class="tbl">
			<thead>
				<tr><th>Package</th><th>Courier</th><th>Last scan</th><th>Cases</th><th /></tr>
			</thead>
			<tbody>
				<tr v-for="row in rows" :key="row.ref">
					<td class="mono">{{ row.ref }}</td>
					<td>{{ row.courier }}<span v-if="row.courier === undefined" class="faint">unassigned</span></td>
					<td>{{ row.lastScan ?? "—" }}</td>
					<td>
						<span v-if="row.openCases > 0" class="badge" :class="{ danger: row.broken }">{{ row.openCases }} open</span>
						<template v-else>–</template>
					</td>
					<td>
						<template v-if="row.canAssign">
							<select v-focus v-if="picking === 'assign:' + row.ref" aria-label="Courier" @change="chose($event, (c) => emit('assign', row.ref, c))" @blur="picking = undefined">
								<option value="">Courier…</option>
								<option v-for="c in couriers" :key="c.id" :value="c.id">{{ c.name }}</option>
							</select>
							<button
								v-else
								type="button"
								class="btn sm"
								:disabled="busy"
								:class="{ disabled: assignNeedsHub && !online }"
								:aria-disabled="assignNeedsHub && !online"
								:title="assignNeedsHub && !online ? assignHint : undefined"
								@click="assignNeedsHub && !online ? undefined : pick('assign:' + row.ref)"
							>
								Assign…
							</button>
						</template>
						<template v-else-if="row.lastScan !== undefined && row.openCases === 0">
							<select v-focus v-if="picking === 'open:' + row.ref" aria-label="Reason" @change="chose($event, (r) => emit('open', row.ref, r))" @blur="picking = undefined">
								<option value="">Reason…</option>
								<option v-for="r in reasons" :key="r.value" :value="r.value">{{ r.text }}</option>
							</select>
							<button
								v-else
								type="button"
								class="btn sm"
								:disabled="busy"
								:class="{ disabled: caseNeedsHub && !online }"
								:aria-disabled="caseNeedsHub && !online"
								:title="caseNeedsHub && !online ? caseHint : undefined"
								@click="caseNeedsHub && !online ? undefined : pick('open:' + row.ref)"
							>
								Open case…
							</button>
						</template>
					</td>
				</tr>
			</tbody>
		</table>
	</div>

	<div class="ph">Open cases</div>
	<p v-if="cases.length === 0" class="hint">No open cases.</p>
	<div v-else class="scroll">
		<table class="tbl">
			<thead>
				<tr><th>About</th><th>Scan</th><th>Reason</th><th>Opened by</th><th>At</th><th /></tr>
			</thead>
			<tbody>
				<tr v-for="c in cases" :key="c.id">
					<td class="mono">{{ c.about }}</td>
					<td>{{ c.scan }}</td>
					<td>{{ c.reason }}</td>
					<td>{{ c.openedBy }}</td>
					<td>{{ c.at }}</td>
					<td>
						<span v-if="c.broken" class="badge danger">rule broken</span>
						<template v-else>
							<select v-focus v-if="picking === 'resolve:' + c.id" aria-label="Outcome" @change="chose($event, (o) => emit('resolve', c.id, o))" @blur="picking = undefined">
								<option value="">Outcome…</option>
								<option v-for="o in outcomes" :key="o" :value="o">{{ o }}</option>
							</select>
							<button v-else type="button" class="btn sm" :disabled="busy" @click="pick('resolve:' + c.id)">Resolve…</button>
						</template>
					</td>
				</tr>
			</tbody>
		</table>
	</div>
</template>
