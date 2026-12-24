---
"causalog": minor
"@causalog/testing": minor
"@causalog/api": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"create-causalog": minor
---

A backlink is `backlinks` on the read side too (RG-1, DR-85). Breaking: a read event's `parents` is now `backlinks` (`event.backlinks.book`), and a fold's selector is `"backlinks.<key>"`; a query whose fold uses `"parents.<key>"` throws when it is defined, with a message naming `"backlinks.<key>"`. `causalog/store`'s `Parents` type is `Backlinks`. In `addBacklink`'s `migrate`, a closure node's `backlinks` holds the ids and `follow` reads the event a key names: `returned.follow.loan.pipe(Effect.map((loan) => loan.backlinks.book))`. `@causalog/testing`'s played story events carry `backlinks`, and the CLI's fold trace reads them. The encoded node (`EncodedEventNode.parents`), the wire and the stores' columns keep `parents`. The template's `AGENTS.md` and its examples read `backlinks`.
