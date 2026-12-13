import { Memory } from "../memory.js"
import { layoutRegistry } from "./layoutContract.js"
import { deviceLedgerContract } from "./deviceLedgerContract.js"

deviceLedgerContract("memory store", { fresh: () => Memory.layer(layoutRegistry) })
