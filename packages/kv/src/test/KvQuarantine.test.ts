import { Layer } from "effect"

import { quarantineContract } from "../../../causalog/src/test/quarantineContract.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Kv } from "../index.js"

quarantineContract("key-value store", {
	fresh: () => Layer.fresh(Kv.layer(layoutRegistry, { backing: Kv.Backing.memory() })),
	reopened: () => {
		const store = Kv.Backing.memory()
		return [Layer.fresh(Kv.layer(layoutRegistry, { backing: store })), Layer.fresh(Kv.layer(layoutRegistry, { backing: store }))]
	},
})
