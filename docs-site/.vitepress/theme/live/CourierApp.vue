<script setup lang="ts">
// A courier's phone: the courier's packages, where each scan stands with the hub, Scan and Flag. Flagging opens a
// case about the package's last scan; in the safe model it needs the hub, so it is greyed while the phone is
// offline, with the reason on hover and in the offline note.
defineProps<{
	rows: ReadonlyArray<{
		ref: string
		status: "synced" | "waiting" | "refused" | "notScanned" | "broken"
		scannedAt?: string
		openCases: number
	}>
	/** When this phone flagged each package, by ref. */
	flagged: Readonly<Record<string, string | undefined>>
	shiftStart?: string
	online: boolean
	/** `2 scans waiting`, for the offline note. */
	waiting: string
	flagNeedsHub: boolean
	busy: boolean
}>()
const emit = defineEmits<{ scan: [ref: string]; flag: [ref: string] }>()

const badges = {
	synced: { class: "success", text: "synced" },
	waiting: { class: "warning", text: "on this phone" },
	refused: { class: "danger", text: "refused" },
} as const
const flagHint = "Flagging a scan needs the hub"
</script>

<template>
	<div v-if="!online" class="block warning">
		<p class="block-title">Offline · {{ waiting }}</p>
		Scans are kept on this phone and sent when it reconnects.<template v-if="flagNeedsHub">{{ " " + flagHint }}.</template>
	</div>
	<div v-if="shiftStart" class="meta shift">Shift started {{ shiftStart }}</div>
	<div class="lst">
		<div v-for="row in rows" :key="row.ref" class="row">
			<div class="grow">
				<span class="mono">{{ row.ref }}</span>
				<span class="meta">
					<template v-if="row.scannedAt">Scanned {{ row.scannedAt }}</template><template v-else>Not scanned yet</template
					><template v-if="flagged[row.ref]"> · you flagged it at {{ flagged[row.ref] }}</template>
				</span>
			</div>
			<span v-if="row.status === 'broken'" class="badge danger">{{ row.openCases }} open cases</span>
			<span v-else-if="row.status !== 'notScanned'" class="badge" :class="badges[row.status].class">{{ badges[row.status].text }}</span>
			<button type="button" class="btn sm" :disabled="busy" @click="emit('scan', row.ref)">Scan</button>
			<button
				type="button"
				class="btn sm"
				:disabled="busy || row.scannedAt === undefined"
				:class="{ disabled: flagNeedsHub && !online }"
				:aria-disabled="flagNeedsHub && !online"
				:title="row.scannedAt === undefined ? 'Nothing to flag: not scanned yet' : flagNeedsHub && !online ? flagHint : undefined"
				@click="flagNeedsHub && !online ? undefined : emit('flag', row.ref)"
			>
				Flag
			</button>
		</div>
	</div>
</template>
