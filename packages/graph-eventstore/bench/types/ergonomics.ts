/**
 * BENCH-ONLY, not library source and not published: the part of the API ergonomics sketch
 * (`docs/architecture/api-ergonomics/sketch.ts`, copied at PR100) that the benchmark's new command styles are
 * written against until the library has the shapes (AE01). Copied as is, except the imports (from the source
 * tree, as every bench file) and the parts the styles do not use (P1 `define`, `domains`, `Rule`, `namesOf`,
 * P7 `Commands.run`), which are left out.
 *
 * Each later PR of the batch switches its style to the library and deletes its part here (README.md):
 *   AE03  P3: `PathsTo`, `Leaf`, `Source`, the kit's `Filter` (done in PR103: the kit's `Filter` is the library's)
 *   AE04  P4: `Refusal`, `refuse`, `Requirement`, `Required`; the kit's `Query` and `Requirement` (done in PR104:
 *         they are the library's; `Answers` stays, over the library's bound requirement, until AE05)
 *   AE05  P2: `Command.make` (the object form), `Id.existing` (done in PR105: the kit's `Command.make` and `Id`
 *         are the library's; `record` builds on them)
 *   AE06  P5: `Command.record`, `FactInput`, `FactInputEncoded` (done in PR107: the kit's `Command.record` is the
 *         library's)
 *   AE07  P6: `Model.make` from lists
 * The file goes when the last of them lands.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { CommandRegistry, Model as CoreModel, Rule as CoreRule } from "../../src/index.js"
import type { AnyCommandDefinition, Query as CoreQuery, SealedEventRegistry } from "../../src/index.js"

// =====================================================================================================================
// P3, P4, P2 and P5 are the library's since PR103, PR104, PR105 and PR107: the kit's `Filter`, `Query`,
// `Requirement`, `refuse`, `Id` (with `Id.existing`), `Command.make` (the object form) and `Command.record`
// =====================================================================================================================

// =====================================================================================================================
// P6. The model takes lists; rules say what the report says
// =====================================================================================================================

type ByName<Cs extends ReadonlyArray<AnyCommandDefinition>> = { readonly [D in Cs[number] as D["name"]]: D }

export const Model = {
	/** A model from lists: the commands need no registry of their own, and no second list of their names. */
	make: <
		const Name extends string,
		Reg extends SealedEventRegistry,
		const Cs extends ReadonlyArray<AnyCommandDefinition>,
		const Qs extends ReadonlyArray<CoreQuery<string, any, any, any>>,
		const Rs extends ReadonlyArray<CoreRule.AnyRule> = readonly [],
	>(
		name: Name,
		definition: { readonly events: Reg; readonly commands: Cs; readonly queries: Qs; readonly rules?: Rs }
	): CoreModel.Model<Name, Reg, CommandRegistry<Reg, ByName<Cs>>, Qs, Rs> =>
		CoreModel.make(name, {
			registry: definition.events,
			commands: definition.commands.reduce(
				(commands: CommandRegistry<Reg, any>, command) => commands.add(command as never),
				new CommandRegistry(definition.events)
			) as CommandRegistry<Reg, ByName<Cs>>,
			queries: definition.queries,
			...(definition.rules === undefined ? {} : { rules: definition.rules }),
		} as never) as never,
}
