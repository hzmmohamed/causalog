/** The alias table on the key-value store (RW02 second half; the contract is `aliasTableContract.ts`). */
import { Layer } from "effect"

import { aliasRegistry, aliasTableContract } from "../../../causalog/src/test/aliasTableContract.js"
import { Kv } from "../index.js"

aliasTableContract("key-value store", {
	fresh: () => Layer.fresh(Kv.layer(aliasRegistry, { backing: Kv.Backing.memory() })),
	reopened: () => {
		const store = Kv.Backing.memory()
		return [Layer.fresh(Kv.layer(aliasRegistry, { backing: store })), Layer.fresh(Kv.layer(aliasRegistry, { backing: store }))]
	},
})
