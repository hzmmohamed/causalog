import { Layer } from "effect"

import { deviceLedgerContract } from "../../../causalog/src/test/deviceLedgerContract.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Kv, ListenableKeyValueStore } from "../index.js"

deviceLedgerContract("key-value store", {
	fresh: () => Layer.fresh(Kv.layer(layoutRegistry, { store: ListenableKeyValueStore.memory() })),
	reopened: () => {
		const store = ListenableKeyValueStore.memory()
		return [Layer.fresh(Kv.layer(layoutRegistry, { store })), Layer.fresh(Kv.layer(layoutRegistry, { store }))]
	},
})
