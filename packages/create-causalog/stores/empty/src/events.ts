// The events, one literal grouped by domain: https://hzmmohamed.github.io/causalog/guide/events
import { Schema as S } from "effect"
import { Registry } from "causalog"

export const events = Registry.define({
	Catalog: {
		ItemAdded: {
			payload: { name: S.String },
			// What makes two recordings one fact: its natural key, here the name.
			oneFactPer: ["name"],
			description: "an item's addition to the catalogue",
		},
	},
})

// Next: rename the domain and the event after yours, and add the others: an event's `backlinks` name the events it
// follows from, and `oneFactPer` what makes two recordings one fact.
