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
 *   AE06  P5: `Command.record`, `FactInput`, `FactInputEncoded`
 *   AE07  P6: `Model.make` from lists
 * The file goes when the last of them lands.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Schema as S } from "effect"
import { CommandRegistry, isOptionalBacklink, Model as CoreModel, Rule as CoreRule } from "../../src/index.js"
import type { ErrorTypeNamesOf } from "../../src/CommandRegistry.js"
import type {
	AnyCommandDefinition,
	CommandDefinition,
	EmittableTag,
	EventIdBrand,
	EventStoreReader,
	Requirement as CoreRequirement,
	RequiredBacklinkKeys,
	Query as CoreQuery,
	SealedEventRegistry,
} from "../../src/index.js"

type Fields = S.Struct.Fields
type Simplify<T> = { [K in keyof T]: T[K] } & {}

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string
type TargetsOf<B> = B extends { readonly target: infer T } ? (T extends ReadonlyArray<infer M> ? M : T) : B extends ReadonlyArray<infer M> ? M : B

// =====================================================================================================================
// P3, P4 and P2 are the library's since PR103, PR104 and PR105: the kit's `Filter`, `Query`, `Requirement`, `refuse`,
// `Id` (with `Id.existing`) and `Command.make` (the object form)
// =====================================================================================================================

// =====================================================================================================================
// P5. Commands derived from a fact
// =====================================================================================================================

/**
 * The input of the command derived from an event: its payload fields and its backlinks, in one flat record. A
 * backlink is the id of a stored event of the backlink's tag. (A registry refuses a tag whose payload field and
 * backlink share a name, so the record is unambiguous; see the study, P5.)
 */
export type FactInput<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> = Simplify<
	S.Schema.Type<Reg["events"][Tag]["payload"]> & {
		readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]>]: EventIdBrand<
			TargetsOf<Reg["events"][Tag]["backlinks"][K]> & string
		>
	}
>

/** {@link FactInput} as a caller writes it: the payload encoded, the backlinks as id strings. */
export type FactInputEncoded<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> = Simplify<
	S.Codec.Encoded<Reg["events"][Tag]["payload"]> & {
		readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]>]: string
	}
>

export interface Kit<Reg extends SealedEventRegistry> extends Omit<CoreModel.Kit<Reg>, "Command"> {
	readonly Command: CoreModel.Kit<Reg>["Command"] & {
		/**
		 * The command derived from a fact: its name is the tag, its input is {@link FactInput}, and it appends that
		 * one event. For facts recorded from elsewhere, which have nothing to decide.
		 */
		readonly record: <
			const Tag extends EmittableTag<Reg> & Tags<Reg>,
			const Errors extends string = never,
		>(
			tag: Tag,
			options: {
				/** REQUIRED, as for any command. */
				readonly offline: boolean
				/** optional: default, the event's description. */
				readonly description?: string
				/** optional: default, none. The first step of the upgrade to a full command. */
				readonly requires?: (
					input: FactInput<Reg, Tag>
				) => ReadonlyArray<CoreRequirement.Bound<any, any, any, CoreRequirement.MetadataOf<string, Errors>, any>>
			}
		) => CommandDefinition<
			Reg,
			S.Codec<FactInput<Reg, Tag>, FactInputEncoded<Reg, Tag>, EventStoreReader>,
			{ readonly [K in Uncapitalize<Tag>]: Tag },
			undefined,
			never,
			Tag,
			Tag,
			Errors
		>
	}
}

/** The errors a bound requirement refuses with. */
export type ErrorsOfBound<R> = R extends CoreRequirement.Bound<any, any, any, infer M, any> ? ErrorTypeNamesOf<M> : never

const camel = (tag: string) => tag.charAt(0).toLowerCase() + tag.slice(1)

export const kit = <Reg extends SealedEventRegistry>(registry: Reg): Kit<Reg> => {
	const core = CoreModel.kit(registry) as CoreModel.Kit<any>
	return {
		...core,
		Command: {
			make: core.Command.make,
			record: (tag, options) => {
				const event = registry.events[tag]!
				// Backlinks added later (optional today) are not part of the derived input: a command that fills
				// them is written out (the study, P8).
				const backlinks = Object.keys(event.backlinks).filter((key) => !isOptionalBacklink(event.backlinks[key]))
				const fields = (event.currentPayload as S.Struct<Fields>).fields
				const clash = backlinks.filter((key) => Object.hasOwn(fields, key))
				if (clash.length > 0)
					throw new Error(`Command.record: "${tag}" has a payload field and a backlink named ${clash.join(", ")}`)
				return core.Command.make(tag, {
					description: options.description ?? `Records ${event.description ?? tag}.`,
					offline: options.offline,
					input: {
						...fields,
						...Object.fromEntries(backlinks.map((key) => [key, core.Id.existing(event.backlinks[key] as string)])),
					},
					...(options.requires === undefined ? {} : { requires: options.requires as never }),
					emits: [tag],
					handle: (input: Record<string, unknown>, chain: any) =>
						chain.add(camel(tag), {
							tag,
							payload: Object.fromEntries(Object.keys(fields).map((key) => [key, input[key]])),
							backlinks: Object.fromEntries(backlinks.map((key) => [key, input[key]])),
						}),
				} as never) as never
			},
		},
	} as Kit<Reg>
}

// =====================================================================================================================
// P6. The model takes lists; rules say what the report says
// =====================================================================================================================

type ByName<Cs extends ReadonlyArray<AnyCommandDefinition>> = { readonly [D in Cs[number] as D["name"]]: D }

export const Model = {
	kit,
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
