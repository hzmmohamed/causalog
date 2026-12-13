/** The alias table on the memory store (RW02 second half; the contract is `aliasTableContract.ts`). */
import { Layer } from "effect"

import { Memory } from "../memory.js"
import { aliasRegistry, aliasTableContract } from "./aliasTableContract.js"

aliasTableContract("memory store", { fresh: () => Layer.fresh(Memory.layer(aliasRegistry)) })
