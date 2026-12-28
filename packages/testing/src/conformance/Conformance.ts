/**
 * The conformance suite, as a store author runs it: `Conformance.suite({ … })` registers every contract case on
 * one store; `everyCapability` and `noCapability` are the flags of a store with every capability, or none.
 */
export { suite, type Options } from "./index.js"
export {
	everyCapability,
	noCapability,
	type Capabilities,
	type CapabilitiesOf,
	type Capability,
} from "./capabilities.js"
