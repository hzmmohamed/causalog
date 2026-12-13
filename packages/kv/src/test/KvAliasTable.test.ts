/** The alias table on the key-value store (RW02 second half; the contract is `aliasTableContract.ts`). */
import { Layer } from "effect"

import { aliasRegistry, aliasTableContract } from "../../../causalog/src/test/aliasTableContract.js"
import { Kv, ListenableKeyValueStore } from "../index.js"

aliasTableContract("key-value store", {
	fresh: () => Layer.fresh(Kv.layer(aliasRegistry, { store: ListenableKeyValueStore.memory() })),
	reopened: () => {
		const store = ListenableKeyValueStore.memory()
		return [Layer.fresh(Kv.layer(aliasRegistry, { store })), Layer.fresh(Kv.layer(aliasRegistry, { store }))]
	},
})
