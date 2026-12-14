import { Memory } from "../memory.js"
import { layoutRegistry } from "./layoutContract.js"
import { quarantineContract } from "./quarantineContract.js"

quarantineContract("memory store", { fresh: () => Memory.layer(layoutRegistry) })
