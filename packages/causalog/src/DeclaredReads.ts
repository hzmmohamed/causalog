/**
 * What `Command.make` knows of a command's reads when it is defined, for
 * `Footprint.of` to read without running the command (QL05): whether it
 * declares `reads` (a function of the input, so only probing sees them), and
 * the requirements its `requires` lists, each with whether the command reads
 * it advisory. Kept beside the command, not on it, so the command's type does
 * not change. Not part of the public surface.
 *
 * @module
 */
import type { RequirementDescription } from "./CommandRegistry.js"

/** A command's reads as `Command.make` saw them. */
export interface DeclaredReads {
	/** Whether the command declares `reads` besides its requirements. */
	readonly reads: boolean
	/** Its requirements, in the order `requires` lists them. */
	readonly requirements: ReadonlyArray<{
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the input, registry and filters vary per requirement
		readonly requirement: RequirementDescription<any, any, any>
		readonly advisory: boolean
	}>
}

const declared = new WeakMap<object, DeclaredReads>()

/** Records `reads` for `command`; returns the command. */
export const declare = <C extends object>(command: C, reads: DeclaredReads): C => {
	declared.set(command, reads)
	return command
}

/** What was recorded for `command`, if it was made by `Command.make`. */
export const declaredReads = (command: object): DeclaredReads | undefined => declared.get(command)
