/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for actor backlinks (I05): the chain's actor slot is pre-filled and not settable, a record's input
// leaves it out, and `define` checks the record form. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import type { InputOf } from "../CommandRegistry.js"
import type { EventIdBrand } from "../GraphNode.js"
import * as Model from "../Model.js"
import { define } from "../RegistryDefine.js"

const registry = define({
	Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
	Cases: {
		CaseOpened: {
			payload: { title: S.String },
			backlinks: { openedBy: "AccountOpened" },
			actor: ["openedBy"],
			oneFactPer: "content",
			authoring: "device",
		},
		CaseNoted: {
			payload: { text: S.String },
			backlinks: { case: "CaseOpened", by: "AccountOpened" },
			actor: { by: "account" },
			oneFactPer: "content",
		},
	},
})

declare const account: EventIdBrand<"AccountOpened">
declare const opened: EventIdBrand<"CaseOpened">

// The actor backlink is not given: the chain fills it.
DraftEventChain.create(registry).add("case", { tag: "CaseOpened", payload: { title: "t" }, backlinks: {} })
DraftEventChain.create(registry).add("note", { tag: "CaseNoted", payload: { text: "t" }, backlinks: { case: opened } })

DraftEventChain.create(registry).add("case", {
	tag: "CaseOpened",
	payload: { title: "t" },
	// @ts-expect-error an actor backlink is not settable
	backlinks: { openedBy: account },
})
DraftEventChain.create(registry).add("note", {
	tag: "CaseNoted",
	payload: { text: "t" },
	// @ts-expect-error nor in the record form
	backlinks: { case: opened, by: account },
})

// A record's input is the payload and the other backlinks.
const { Command } = Model.kit(registry)
const commands = Model.make("Cases", { events: registry, commands: [Command.record("CaseNoted", { offline: true })], queries: [] })
	.commands
type NotedInput = InputOf<typeof commands, "CaseNoted">
export const input: NotedInput = { text: "t", case: opened }
// @ts-expect-error the actor backlink is not an input
export const spoofed: NotedInput = { text: "t", case: opened, by: account }

// @ts-expect-error the record form names the event's own backlinks
define({ Org: { DepotOpened: { payload: {}, actor: { openedBy: "account" }, oneFactPer: "occurrence" } } })
// @ts-expect-error by a principal kind
define({ Org: { AccountOpened: { payload: {}, oneFactPer: "occurrence" }, DepotOpened: { payload: {}, backlinks: { by: "AccountOpened" }, actor: { by: "tenant" }, oneFactPer: "occurrence" } } })
// @ts-expect-error authoring is "device" or "hub"
define({ Org: { DepotOpened: { payload: {}, oneFactPer: "occurrence", authoring: "phone" } } })
