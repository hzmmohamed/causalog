// Step 2 of the guide (docs-site/guide/events.md): the events, one literal grouped by domain.
import { Schema as S } from "effect"
import { Registry } from "graph-eventstore"

export const library = Registry.define({
	Catalog: {
		BookAdded: {
			payload: { title: S.String, isbn: S.String },
			// What makes two recordings one fact: its natural key, here the ISBN.
			oneFactPer: ["isbn"],
			description: "a book's addition to the catalogue",
		},
		MemberRegistered: {
			payload: { name: S.String },
			oneFactPer: ["name"],
			description: "a member's registration",
		},
	},
	Lending: {
		BookLoaned: {
			payload: { day: S.String },
			// The loan's parents: the book and the member. A backlink may cross domains.
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			// A key may name backlinks as well as payload fields: one loan of a book to a member per day.
			oneFactPer: ["book", "member", "day"],
		},
		BookReturned: {
			payload: {},
			backlinks: { loan: "BookLoaned" },
			// One return per loan.
			oneFactPer: ["loan"],
		},
	},
})
