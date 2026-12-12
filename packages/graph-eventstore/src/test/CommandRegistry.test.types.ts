/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T35 (first half) and R04: the command registry's type
// records each command's name, input, errors, emitted tags and reply; a
// duplicate name does not compile; a command may list in `requires` a
// requirement from another domain's kit, typed by that domain's registry, and
// its refusals are in the command's type. Checked by `pnpm typecheck`.

import { Effect, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import * as Registry from "../Registry.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"

import type {
	CommandName,
	EmitsOf,
	ErrorsOf,
	InputEncodedOf,
	InputOf,
	MaterializedContext,
	ReplyOf,
} from "../CommandRegistry.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { StoredEvent } from "../Event.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// --- A registry that records its commands -------------------------------------

const library = new CommandRegistry(stressRegistry)
const { Command } = Model.kit(stressRegistry)

const NotOnLoan = Requirement.make(library, "Not on loan", {
	otherwise: Requirement.refuse("BookOnLoan", "This copy is on loan."),
	description: "The copy is on the shelf.",
	alsoRefusesWith: [Requirement.refuse("MemberSuspended", "Suspended.")],
})
	.input(S.Struct({ title: S.String }))
	.validate(() => Effect.succeed(true))

const loanBook = Command.make("LoanBook", {
	description: "Loans a copy; replies with when it is due.",
	offline: false,
	input: { member: S.String, title: S.String, days: S.NumberFromString },
	requires: (input) => [NotOnLoan.for({ title: input.title })],
	emits: ["Organization"],
	reply: S.Struct({ due: S.String }),
	handle: (_input, chain) => ({
		chain: chain.add("loan", { tag: "Organization", payload: {}, backlinks: {} }),
		reply: { due: "2026-12-25" },
	}),
})
const openProject = Command.make("OpenProject", {
	description: "Opens an organization with a project.",
	offline: true,
	input: {},
	emits: ["Organization", "Project"],
	handle: (_input, chain) =>
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } })),
})
const commands = library.add(loanBook).add(openProject)
type Commands = typeof commands

const names: Equals<CommandName<Commands>, "LoanBook" | "OpenProject"> = true
const input: Equals<
	InputOf<Commands, "LoanBook">,
	{ readonly member: string; readonly title: string; readonly days: number }
> = true
const encoded: Equals<
	InputEncodedOf<Commands, "LoanBook">,
	{ readonly member: string; readonly title: string; readonly days: string }
> = true
const errors: Equals<ErrorsOf<Commands, "LoanBook">, "BookOnLoan" | "MemberSuspended"> = true
const noErrors: Equals<ErrorsOf<Commands, "OpenProject">, never> = true
const emits: Equals<EmitsOf<Commands, "OpenProject">, "Organization" | "Project"> = true
const reply: Equals<ReplyOf<Commands, "LoanBook">, { readonly due: string }> = true
const noReply: Equals<ReplyOf<Commands, "OpenProject">, undefined> = true
// The registry it was added to is unchanged.
const empty: Equals<CommandName<typeof library>, never> = true
void [names, input, encoded, errors, noErrors, emits, reply, noReply, empty]

// @ts-expect-error -- "Nope" is not a command of this registry
type _Missing = InputOf<Commands, "Nope">

// A command is looked up by name, typed.
const looked: typeof loanBook = commands.commands.LoanBook
void looked

// A duplicate name does not compile.
// @ts-expect-error -- "LoanBook" is already registered
commands.add(loanBook)

// A name that is not a literal does not compile: the registry could not record it.
declare const anyName: string
const wide = Command.make(anyName, {
	description: "Has a name that is not a literal.",
	offline: true,
	input: {},
	emits: ["Organization"],
	handle: (_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
})// @ts-expect-error -- the name is `string`
library.add(wide)

// --- R04: a requirement of another registry -----------------------------------
// The refused case of composable-registries §3.2: Assets owns the rule over its
// own tags; Shipping's registry shares `DeviceIssued` with it (the same entry,
// by reference) and does not hold `DeviceReturned`, yet requires the rule.

const company = Registry.define({
	Assets: {
		DeviceRegistered: { payload: { serial: S.String }, oneFactPer: ["serial"] },
		DeviceIssued: { payload: {}, backlinks: { device: "DeviceRegistered" }, oneFactPer: ["device"] },
		DeviceReturned: { payload: {}, backlinks: { issue: "DeviceIssued" }, oneFactPer: ["issue"] },
	},
	Shipping: {
		PackageRegistered: { payload: { code: S.String }, oneFactPer: ["code"] },
		PackageScanned: {
			payload: { at: S.String },
			backlinks: { package: "PackageRegistered", deviceIssue: "DeviceIssued" },
			oneFactPer: ["at", "package", "deviceIssue"],
		},
	},
})

const assets = {
	events: {
		DeviceRegistered: company.events.DeviceRegistered,
		DeviceIssued: company.events.DeviceIssued,
		DeviceReturned: company.events.DeviceReturned,
	},
}

const shipping = {
	events: {
		DeviceRegistered: company.events.DeviceRegistered,
		DeviceIssued: company.events.DeviceIssued,
		PackageRegistered: company.events.PackageRegistered,
		PackageScanned: company.events.PackageScanned,
	},
}

const shared: Equals<
	(typeof shipping)["events"]["DeviceIssued"],
	(typeof assets)["events"]["DeviceIssued"]
> = true
void shared

// @ts-expect-error -- Shipping does not hold DeviceReturned
makeLineageEventFilter(shipping, "DeviceReturned", {})

// A rule Assets owns and offers to others, from Assets' kit: typed by Assets'
// own registry.
const Assets = Model.kit(assets)
const Shipping = Model.kit(shipping)
const DeviceStillHeld = Assets.Requirement.make("Device still held", {
	otherwise: Requirement.refuse("DeviceReturned", "This device was returned."),
	description: "The issue has no return.",
})
	.input(S.Struct({ issue: S.String }))
	.filters(({ issue }) => ({
		returns: makeLineageEventFilter(assets, "DeviceReturned", {
			lineage: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] },
		}),
	}))
	.validate((_input, context) =>
		Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0)
	)

// Shipping's command lists it in `requires`: Shipping's kit takes a
// requirement of another registry.
const scan = Shipping.Command.make("ScanPackage", {
	description: "Scans a package with an issued device; refused once the device is returned.",
	offline: false,
	input: { package: S.String, deviceIssue: S.String, at: S.String },
	requires: (input) => [DeviceStillHeld.for({ issue: input.deviceIssue })],
	emits: ["PackageScanned"],
	handle: (input, chain) =>
		chain.add("scan", {
			tag: "PackageScanned",
			payload: { at: input.at },
			backlinks: {
				package: input.package as EventIdBrand<"PackageRegistered">,
				deviceIssue: input.deviceIssue as EventIdBrand<"DeviceIssued">,
			},
		}),
})

// The requirement is typed by Assets' registry, not Shipping's: its reads are
// Assets' events.
type ReadsOf<D> =
	D extends Requirement.Definition<any, infer PReg, infer F, any, any> ? MaterializedContext<PReg, F> : never
const returns: Stream.Stream<StoredEvent<typeof assets, "DeviceReturned">> =
	null as unknown as ReadsOf<typeof DeviceStillHeld>["returns"]
// @ts-expect-error -- the stream holds DeviceReturned events, not DeviceIssued
const issued: Stream.Stream<StoredEvent<typeof assets, "DeviceIssued">> = returns
void issued

const scanErrors: Equals<
	ErrorsOf<CommandRegistry<typeof shipping, { ScanPackage: typeof scan }>, "ScanPackage">,
	"DeviceReturned"
> = true
void scanErrors

// The command is still typed by Shipping: it cannot emit an Assets tag.
Shipping.Command.make("ReturnFromShipping", {
	description: "Tries to return a device from Shipping.",
	offline: true,
	input: {},
	// @ts-expect-error -- DeviceReturned is not a Shipping tag
	emits: ["DeviceReturned"],
	handle: (_input, chain) => chain,
})
