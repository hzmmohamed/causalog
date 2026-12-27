import { Layer } from "effect"

import { deviceLedgerContract } from "../../../causalog/src/test/deviceLedgerContract.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Kv } from "../index.js"

deviceLedgerContract("key-value store", {
	fresh: () => Layer.fresh(Kv.layer(layoutRegistry, { backing: Kv.Backing.memory() })),
	reopened: () => {
		const store = Kv.Backing.memory()
		return [Layer.fresh(Kv.layer(layoutRegistry, { backing: store })), Layer.fresh(Kv.layer(layoutRegistry, { backing: store }))]
	},
})
